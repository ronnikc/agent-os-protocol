// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Genuine Windows OS Confinement Driver (`@agent-os/local-sandbox`, Phase 44 Sprint 44.0.2 + 44.0.5).
 *
 * Implements real Windows read/write/egress & process-tree confinement:
 * 1. **Tier 1 Native Windows AppContainer + Job Objects (`windows-appcontainer-job`):**
 *    - Creates an ephemeral isolated AppContainer profile (`CreateAppContainerProfile` /
 *      `DeriveAppContainerSidFromAppContainerName`) with ZERO network capability SIDs
 *      (`CapabilityCount = 0`), so the Windows kernel / WFP blocks unauthorized outbound egress.
 *    - Enforces exact `writablePaths`: grants read-only `(OI)(CI)RX` on workspace when read-only
 *      or narrowed, and `(OI)(CI)M` ONLY on realpath-validated writable subdirectories.
 *    - Protects workspace secret files & `deniedReadPaths` under a per-workspace Windows Named Mutex
 *      and ref-counted crash-recovery lease: saves each secret's EXACT original DACL SDDL before
 *      granting `workDir`, enables inheritance protection copying ALL original user/custom ACEs while
 *      stripping only AppContainer package SIDs (`S-1-15-2-*`), and restores the EXACT original DACL
 *      byte-for-byte via `FileSecurity`/`DirectorySecurity.SetAccessControl` once no active sandbox
 *      sessions remain (NEVER calling `icacls /reset`, never weakening user ACLs, crash-recoverable).
 *    - Locks down temporary staging files (`stageDir`) to owner-only DACL so AppContainer or
 *      other local accounts cannot inspect session/config files.
 *    - Validates EVERY Win32 return value (`SetInformationJobObject`, `AssignProcessToJobObject`,
 *      `ResumeThread`) before resuming the child, terminating cleanly on any failure.
 *    - Supports live `AbortSignal` cancellation terminating the Windows Job Object process tree
 *      immediately while preserving full `finally` ACL & profile cleanup.
 *    - Resolves PATH-based executables (`.exe`, `.com`, `.cmd`, `.bat`) cleanly.
 * 2. **Tier 2 Explicit Container (`docker`/`podman`) Driver:**
 *    - ONLY used when explicitly selected via `preferredDriver: 'container'`; NEVER substituted
 *      silently when AppContainer fails.
 * 3. **Strict Fail-Closed Guarantee (`WINDOWS_STRICT_SANDBOX_UNAVAILABLE`):**
 *    - Probe actually executes a real ephemeral AppContainer + Job Object launch before reporting
 *      confinement guarantees — never claiming guarantees from profile create/delete alone.
 */

import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  listWorkspaceSecretPaths,
  redactSensitiveText,
  type WorkspaceSecretPath,
} from '@agent-os-protocol/protocol-core';
import { detectContainerRuntime, buildStrictContainerArgs, type ContainerRuntimeName } from './container-sandbox.js';

export const WINDOWS_STRICT_SANDBOX_UNAVAILABLE_CODE = 'WINDOWS_STRICT_SANDBOX_UNAVAILABLE' as const;

export type WindowsSandboxDriverKind =
  | 'windows-appcontainer-job'
  | 'windows-tier2-container'
  | 'windows-wsl2'
  | 'unavailable';

export interface WindowsSandboxBoundaryReport {
  platform: NodeJS.Platform;
  driver: WindowsSandboxDriverKind;
  available: boolean;
  filesystemReadConfined: boolean;
  filesystemWriteConfined: boolean;
  networkEgressConfined: boolean;
  processTreeKillGuaranteed: boolean;
  credentialEnvScrubbed: boolean;
  appContainerSupported: boolean;
  containerRuntime: ContainerRuntimeName | null;
  wslAvailable: boolean;
  detail: string;
}

export interface WindowsAppContainerRunOptions {
  command: string;
  args: string[];
  workspaceDir: string;
  env: Record<string, string>;
  timeoutMs?: number;
  allowNetworkLoopbackOnly?: boolean;
  denyAllNetwork?: boolean;
  readOnlyWorkspace?: boolean;
  /** Exact validated writable directories inside workspaceDir (empty => strictly read-only workspace). */
  writablePaths?: readonly string[];
  memoryLimitMb?: number;
  maxProcesses?: number;
  secretPaths?: readonly WorkspaceSecretPath[];
  /** Explicit driver preference; default tries native AppContainer+Job ONLY (never silently falls back to WSL/container). */
  preferredDriver?: 'auto' | 'appcontainer' | 'container' | 'wsl2';
  containerImage?: string;
  forceUnavailable?: boolean;
  /** Optional AbortSignal for live cancellation killing the entire Job Object tree and cleaning up ACLs/profile. */
  signal?: AbortSignal;
}

export interface WindowsAppContainerRunResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  cancelled?: boolean;
  stdout: string;
  stderr: string;
  driver: WindowsSandboxDriverKind;
  boundary: WindowsSandboxBoundaryReport;
  errorCode?: typeof WINDOWS_STRICT_SANDBOX_UNAVAILABLE_CODE | 'WINDOWS_SANDBOX_LAUNCH_FAILED';
}

const APPCONTAINER_CSHARP_HELPER = String.raw`
using System;
using System.IO;
using System.Text;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class AgentOsAppContainerRunner {
  private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
  private const uint CREATE_SUSPENDED = 0x00000004;
  private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
  private const uint CREATE_NO_WINDOW = 0x08000000;
  private const uint STARTF_USESTDHANDLES = 0x00000100;
  private const int PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = 0x00020009;
  private const uint HANDLE_FLAG_INHERIT = 0x00000001;
  private const int JobObjectExtendedLimitInformation = 9;
  private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  private const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;
  private const uint JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200;
  private const uint WAIT_OBJECT_0 = 0x00000000;
  private const uint WAIT_TIMEOUT = 0x00000102;

  [StructLayout(LayoutKind.Sequential)]
  private struct SECURITY_ATTRIBUTES {
    public int nLength;
    public IntPtr lpSecurityDescriptor;
    public bool bInheritHandle;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct SECURITY_CAPABILITIES {
    public IntPtr AppContainerSid;
    public IntPtr Capabilities;
    public uint CapabilityCount;
    public uint Reserved;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public uint dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public ushort wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct STARTUPINFOEX {
    public STARTUPINFO StartupInfo;
    public IntPtr lpAttributeList;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public uint dwProcessId;
    public uint dwThreadId;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct IO_COUNTERS {
    public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
    public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = false)]
  private static extern int CreateAppContainerProfile(
    string pszAppContainerName,
    string pszDisplayName,
    string pszDescription,
    IntPtr pCapabilities,
    uint dwCapabilityCount,
    out IntPtr ppSidAppContainerSid);

  [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = false)]
  private static extern int DeriveAppContainerSidFromAppContainerName(
    string pszAppContainerName,
    out IntPtr ppsidAppContainerSid);

  [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = false)]
  private static extern int DeleteAppContainerProfile(string pszAppContainerName);

  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool ConvertSidToStringSidW(IntPtr Sid, out IntPtr StringSid);

  [DllImport("advapi32.dll")]
  private static extern IntPtr FreeSid(IntPtr pSid);

  [DllImport("kernel32.dll")]
  private static extern IntPtr LocalFree(IntPtr hMem);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool InitializeProcThreadAttributeList(
    IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool UpdateProcThreadAttribute(
    IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute,
    IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

  [DllImport("kernel32.dll")]
  private static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CreateProcessW(
    string lpApplicationName,
    StringBuilder lpCommandLine,
    IntPtr lpProcessAttributes,
    IntPtr lpThreadAttributes,
    bool bInheritHandles,
    uint dwCreationFlags,
    IntPtr lpEnvironment,
    string lpCurrentDirectory,
    ref STARTUPINFOEX lpStartupInfo,
    out PROCESS_INFORMATION lpProcessInformation);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetInformationJobObject(
    IntPtr hJob, int JobObjectInfoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint ResumeThread(IntPtr hThread);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CreatePipe(
    out IntPtr hReadPipe, out IntPtr hWritePipe, ref SECURITY_ATTRIBUTES lpPipeAttributes, uint nSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool ReadFile(
    IntPtr hFile, byte[] lpBuffer, uint nNumberOfBytesToRead, out uint lpNumberOfBytesRead, IntPtr lpOverlapped);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr hObject);

  public static string CreateProfileAndGetSid(string name) {
    IntPtr sid = IntPtr.Zero;
    int hr = CreateAppContainerProfile(name, "Agent OS Sandbox", "Ephemeral Agent OS AppContainer", IntPtr.Zero, 0, out sid);
    if (hr != 0) {
      // Only fall back to DeriveAppContainerSidFromAppContainerName on ERROR_ALREADY_EXISTS (0x800700B7)
      if (hr != unchecked((int)0x800700B7)) {
        throw new Win32Exception(hr, "CreateAppContainerProfile failed (hr=0x" + hr.ToString("X8") + ")");
      }
      hr = DeriveAppContainerSidFromAppContainerName(name, out sid);
      if (hr != 0 || sid == IntPtr.Zero) throw new Win32Exception(hr, "DeriveAppContainerSidFromAppContainerName failed");
    }
    try {
      IntPtr strPtr = IntPtr.Zero;
      if (!ConvertSidToStringSidW(sid, out strPtr)) throw new Win32Exception(Marshal.GetLastWin32Error());
      try {
        return Marshal.PtrToStringUni(strPtr);
      } finally {
        LocalFree(strPtr);
      }
    } finally {
      FreeSid(sid);
    }
  }

  public static void DeleteProfile(string name) {
    try { DeleteAppContainerProfile(name); } catch {}
  }

  private static string ReadAllPipe(IntPtr hRead) {
    using (var ms = new MemoryStream()) {
      byte[] buf = new byte[4096];
      uint read = 0;
      while (ReadFile(hRead, buf, (uint)buf.Length, out read, IntPtr.Zero) && read > 0) {
        ms.Write(buf, 0, (int)read);
      }
      return Encoding.UTF8.GetString(ms.ToArray());
    }
  }

  public static string[] RunInProfile(
    string profileName,
    string applicationPath,
    string commandLine,
    string workDir,
    string[] envEntries,
    int timeoutMs,
    uint maxProcesses,
    ulong memoryLimitBytes,
    string cancelFlagPath) {

    IntPtr sid = IntPtr.Zero;
    int hr = DeriveAppContainerSidFromAppContainerName(profileName, out sid);
    if (hr != 0 || sid == IntPtr.Zero) throw new Win32Exception(hr, "DeriveAppContainerSid failed");

    IntPtr attrList = IntPtr.Zero;
    bool attrInitialized = false;
    IntPtr capsPtr = IntPtr.Zero;
    IntPtr envPtr = IntPtr.Zero;
    IntPtr hJob = IntPtr.Zero;
    IntPtr hInR = IntPtr.Zero, hInW = IntPtr.Zero;
    IntPtr hOutR = IntPtr.Zero, hOutW = IntPtr.Zero, hErrR = IntPtr.Zero, hErrW = IntPtr.Zero;
    PROCESS_INFORMATION pi = new PROCESS_INFORMATION();

    try {
      var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = true };
      if (!CreatePipe(out hInR, out hInW, ref sa, 0)) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreatePipe(in)");
      CloseHandle(hInW); hInW = IntPtr.Zero;
      if (!CreatePipe(out hOutR, out hOutW, ref sa, 0)) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreatePipe(out)");
      if (!CreatePipe(out hErrR, out hErrW, ref sa, 0)) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreatePipe(err)");
      if (!SetHandleInformation(hOutR, HANDLE_FLAG_INHERIT, 0)) throw new Win32Exception(Marshal.GetLastWin32Error(), "SetHandleInformation(out)");
      if (!SetHandleInformation(hErrR, HANDLE_FLAG_INHERIT, 0)) throw new Win32Exception(Marshal.GetLastWin32Error(), "SetHandleInformation(err)");

      IntPtr size = IntPtr.Zero;
      InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
      attrList = Marshal.AllocHGlobal(size);
      if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref size)) throw new Win32Exception(Marshal.GetLastWin32Error(), "InitializeProcThreadAttributeList");
      attrInitialized = true;

      var sc = new SECURITY_CAPABILITIES {
        AppContainerSid = sid,
        Capabilities = IntPtr.Zero,
        CapabilityCount = 0,
        Reserved = 0
      };
      capsPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SECURITY_CAPABILITIES)));
      Marshal.StructureToPtr(sc, capsPtr, false);
      if (!UpdateProcThreadAttribute(
        attrList, 0, (IntPtr)PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
        capsPtr, (IntPtr)Marshal.SizeOf(typeof(SECURITY_CAPABILITIES)), IntPtr.Zero, IntPtr.Zero)) {
        throw new Win32Exception(Marshal.GetLastWin32Error(), "UpdateProcThreadAttribute");
      }

      var si = new STARTUPINFOEX();
      si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
      si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
      si.StartupInfo.hStdOutput = hOutW;
      si.StartupInfo.hStdError = hErrW;
      si.StartupInfo.hStdInput = hInR;
      si.lpAttributeList = attrList;

      hJob = CreateJobObjectW(IntPtr.Zero, null);
      if (hJob == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObjectW");
      var jeli = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
      jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_JOB_MEMORY;
      jeli.BasicLimitInformation.ActiveProcessLimit = maxProcesses > 0 ? maxProcesses : 32;
      jeli.JobMemoryLimit = new UIntPtr(memoryLimitBytes > 0 ? memoryLimitBytes : (ulong)(512UL * 1024UL * 1024UL));
      int jeliSize = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
      IntPtr jeliPtr = Marshal.AllocHGlobal(jeliSize);
      try {
        Marshal.StructureToPtr(jeli, jeliPtr, false);
        if (!SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, jeliPtr, (uint)jeliSize)) {
          throw new Win32Exception(Marshal.GetLastWin32Error(), "SetInformationJobObject failed");
        }
      } finally {
        Marshal.FreeHGlobal(jeliPtr);
      }

      if (envEntries != null && envEntries.Length > 0) {
        string envBlock = string.Join("\0", envEntries) + "\0\0";
        byte[] envBytes = Encoding.Unicode.GetBytes(envBlock);
        envPtr = Marshal.AllocHGlobal(envBytes.Length);
        Marshal.Copy(envBytes, 0, envPtr, envBytes.Length);
      }

      var cmdSb = new StringBuilder(commandLine);
      uint flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW;
      if (!CreateProcessW(applicationPath, cmdSb, IntPtr.Zero, IntPtr.Zero, true, flags, envPtr, workDir, ref si, out pi)) {
        int cpErr = Marshal.GetLastWin32Error();
        CloseHandle(hInR);
        throw new Win32Exception(cpErr, "CreateProcessW(err=" + cpErr + ")");
      }
      CloseHandle(hInR);
      CloseHandle(hOutW); hOutW = IntPtr.Zero;
      CloseHandle(hErrW); hErrW = IntPtr.Zero;

      // Fail closed BEFORE resuming child if Job Object assignment fails!
      if (!AssignProcessToJobObject(hJob, pi.hProcess)) {
        int assignErr = Marshal.GetLastWin32Error();
        TerminateProcess(pi.hProcess, 1);
        throw new Win32Exception(assignErr, "AssignProcessToJobObject failed (err=" + assignErr + ")");
      }

      // Check cancellation BEFORE resuming suspended child!
      if (!string.IsNullOrEmpty(cancelFlagPath) && File.Exists(cancelFlagPath)) {
        TerminateJobObject(hJob, 130);
        return new string[] { "0", "1", "130", "", "" };
      }

      if (ResumeThread(pi.hThread) == 0xFFFFFFFFu) {
        int resErr = Marshal.GetLastWin32Error();
        TerminateJobObject(hJob, 1);
        throw new Win32Exception(resErr, "ResumeThread failed (err=" + resErr + ")");
      }

      var tOut = System.Threading.Tasks.Task.Run(() => ReadAllPipe(hOutR));
      var tErr = System.Threading.Tasks.Task.Run(() => ReadAllPipe(hErrR));

      int remaining = Math.Max(500, timeoutMs);
      bool timedOut = false;
      bool cancelled = false;
      while (true) {
        if (!string.IsNullOrEmpty(cancelFlagPath) && File.Exists(cancelFlagPath)) {
          cancelled = true;
          TerminateJobObject(hJob, 130);
          WaitForSingleObject(pi.hProcess, 3000);
          break;
        }
        uint step = (uint)Math.Min(50, remaining);
        uint waitRes = WaitForSingleObject(pi.hProcess, step);
        if (waitRes == WAIT_OBJECT_0) break;
        if (waitRes != WAIT_TIMEOUT) {
          TerminateJobObject(hJob, 1);
          break;
        }
        remaining -= (int)step;
        if (remaining <= 0) {
          timedOut = true;
          TerminateJobObject(hJob, 124);
          WaitForSingleObject(pi.hProcess, 3000);
          break;
        }
      }

      uint exitCode = 1;
      if (!GetExitCodeProcess(pi.hProcess, out exitCode)) {
        exitCode = 1;
      }
      // Ensure entire process tree is terminated before returning
      TerminateJobObject(hJob, exitCode);
      tOut.Wait(2000);
      tErr.Wait(2000);
      string stdout = tOut.IsCompleted ? tOut.Result : "";
      string stderr = tErr.IsCompleted ? tErr.Result : "";
      return new string[] { timedOut ? "1" : "0", cancelled ? "1" : "0", exitCode.ToString(), stdout, stderr };
    } finally {
      if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
      if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
      if (hJob != IntPtr.Zero) { TerminateJobObject(hJob, 1); CloseHandle(hJob); }
      if (hInR != IntPtr.Zero) CloseHandle(hInR);
      if (hInW != IntPtr.Zero) CloseHandle(hInW);
      if (hOutR != IntPtr.Zero) CloseHandle(hOutR);
      if (hOutW != IntPtr.Zero) CloseHandle(hOutW);
      if (hErrR != IntPtr.Zero) CloseHandle(hErrR);
      if (hErrW != IntPtr.Zero) CloseHandle(hErrW);
      if (envPtr != IntPtr.Zero) Marshal.FreeHGlobal(envPtr);
      if (capsPtr != IntPtr.Zero) Marshal.FreeHGlobal(capsPtr);
      if (attrList != IntPtr.Zero) {
        if (attrInitialized) DeleteProcThreadAttributeList(attrList);
        Marshal.FreeHGlobal(attrList);
      }
      if (sid != IntPtr.Zero) FreeSid(sid);
    }
  }
}
`;

let cachedAppContainerProbe: WindowsSandboxBoundaryReport | null = null;

function isWslAvailable(): boolean {
  if (platform() !== 'win32') return false;
  try {
    execFileSync('wsl.exe', ['--status'], { stdio: 'pipe', windowsHide: true, timeout: 2_500 });
    return true;
  } catch {
    return false;
  }
}

function quoteWinArg(arg: string): string {
  if (!arg) return '""';
  if (!/[\s"&|<>^]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/**
 * Resolves a Windows command name (bare PATH command like `node`, `git`, `cmd`, or explicit path)
 * honoring `PATH` and `PATHEXT`. Returns `{ applicationPath, commandLine, grantedExeFile }`.
 */
export function resolveWindowsExecutable(
  command: string,
  args: readonly string[],
  envPath: string = process.env.PATH || process.env.Path || '',
  pathExtRaw: string = process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
  baseDir?: string,
): { resolvedPath: string; applicationPath: string; commandLine: string; isBatch: boolean } | null {
  const raw = String(command ?? '').trim();
  if (!raw) return null;
  const exts = pathExtRaw
    .split(';')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  const tryFile = (candidate: string): string | null => {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    } catch {
      // ignore
    }
    if (!extname(candidate)) {
      for (const ext of exts) {
        const withExt = `${candidate}${ext}`;
        try {
          if (existsSync(withExt) && statSync(withExt).isFile()) return withExt;
        } catch {
          // ignore
        }
      }
    }
    return null;
  };

  let found: string | null = null;
  if (isAbsolute(raw) || raw.includes('\\') || raw.includes('/')) {
    found = tryFile(isAbsolute(raw) ? resolve(raw) : resolve(baseDir || process.cwd(), raw));
  } else {
    for (const dir of envPath.split(delimiter)) {
      if (!dir.trim()) continue;
      found = tryFile(join(dir.trim(), raw));
      if (found) break;
    }
  }
  if (!found) return null;

  const lowerExt = extname(found).toLowerCase();
  if (!['.exe', '.com', '.cmd', '.bat'].includes(lowerExt)) {
    return null;
  }
  const isBatch = lowerExt === '.cmd' || lowerExt === '.bat';
  if (isBatch) {
    const comspec = process.env.ComSpec || join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
    const cmdLine = `${quoteWinArg(comspec)} /d /c ${quoteWinArg(found)} ${args.map(quoteWinArg).join(' ')}`.trim();
    return { resolvedPath: found, applicationPath: comspec, commandLine: cmdLine, isBatch: true };
  }
  const cmdLine = [quoteWinArg(found), ...args.map(quoteWinArg)].join(' ');
  return { resolvedPath: found, applicationPath: found, commandLine: cmdLine, isBatch: false };
}

function lockDownOwnerOnlyDirScript(dirVar: string): string {
  return [
    `$aclTmp = New-Object System.Security.AccessControl.DirectorySecurity`,
    `$aclTmp.SetAccessRuleProtection($true, $false)`,
    `$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User`,
    `$aclTmp.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($me, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))`,
    `[System.IO.Directory]::SetAccessControl(${dirVar}, $aclTmp)`,
  ].join('\n');
}

function cleanWindowsPowerShellEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Strip PowerShell 7 PSModulePath so Windows PowerShell 5.1 autoloads its own built-in modules cleanly.
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === 'psmodulepath') delete env[k];
  }
  return env;
}

/**
 * Probes genuine Windows AppContainer + Job Object enforcement on this host by ACTUALLY executing
 * a lightweight child process inside an ephemeral AppContainer + Job Object (cached per process).
 * Reports confinement guarantees ONLY when established by genuine launch & Job enforcement.
 */
export function probeWindowsSandboxBoundary(options: {
  osPlatform?: NodeJS.Platform;
  forceUnavailable?: boolean;
  bypassCache?: boolean;
} = {}): WindowsSandboxBoundaryReport {
  const os = options.osPlatform ?? platform();
  if (options.forceUnavailable) {
    return {
      platform: os,
      driver: 'unavailable',
      available: false,
      filesystemReadConfined: false,
      filesystemWriteConfined: false,
      networkEgressConfined: false,
      processTreeKillGuaranteed: false,
      credentialEnvScrubbed: true,
      appContainerSupported: false,
      containerRuntime: null,
      wslAvailable: false,
      detail:
        'Strict Windows read/egress confinement unavailable on this host (fail-closed: Job Objects + Low Integrity alone do not enforce read or network isolation).',
    };
  }
  if (os !== 'win32') {
    return {
      platform: os,
      driver: 'unavailable',
      available: false,
      filesystemReadConfined: false,
      filesystemWriteConfined: false,
      networkEgressConfined: false,
      processTreeKillGuaranteed: false,
      credentialEnvScrubbed: true,
      appContainerSupported: false,
      containerRuntime: null,
      wslAvailable: false,
      detail: `Windows AppContainer driver only applies on win32 (current host: ${os}).`,
    };
  }
  if (!options.bypassCache && cachedAppContainerProbe) {
    return { ...cachedAppContainerProbe };
  }

  const containerRuntime = detectContainerRuntime();
  const wslAvailable = isWslAvailable();

  // Genuine launch probe: creates ephemeral AppContainer profile, assigns Job Object, runs `node -e "0"`
  // inside AppContainer with zero network capabilities, and verifies exitCode == 0.
  let appContainerSupported = false;
  let probeNote = '';
  const probeDir = mkdtempSync(join(tmpdir(), 'aos-ac-probe-'));
  try {
    const csFile = join(probeDir, 'runner.cs');
    const psFile = join(probeDir, 'probe.ps1');
    const probeWork = join(probeDir, 'work');
    const probeLocal = join(probeWork, 'AppData', 'Local');
    const probeRoaming = join(probeWork, 'AppData', 'Roaming');
    mkdirSync(probeLocal, { recursive: true });
    mkdirSync(probeRoaming, { recursive: true });
    const profileName = `AgentOS.Probe.${randomBytes(4).toString('hex')}`;
    const resolved = resolveWindowsExecutable(process.execPath, ['-e', 'process.exit(0)']);
    if (!resolved) throw new Error('Could not resolve probe executable.');
    writeFileSync(csFile, APPCONTAINER_CSHARP_HELPER, 'utf8');
    writeFileSync(
      psFile,
      [
        `$ErrorActionPreference = 'Stop'`,
        `Add-Type -Path '${csFile.replace(/'/g, "''")}'`,
        `$work = '${probeWork.replace(/'/g, "''")}'`,
        `$exePath = '${resolved.resolvedPath.replace(/'/g, "''")}'`,
        `$grantedProbeExe = $false`,
        `$sid = $null`,
        `try {`,
        `  $sid = [AgentOsAppContainerRunner]::CreateProfileAndGetSid('${profileName}')`,
        `  & icacls.exe $work /grant "*$($sid):(OI)(CI)M" /Q | Out-Null`,
        `  if ($LASTEXITCODE -ne 0) { throw "icacls grant failed" }`,
        `  $normProbeExe = $exePath.ToLowerInvariant()`,
        `  if (-not ($normProbeExe.StartsWith('c:\\program files') -or $normProbeExe.StartsWith('c:\\windows'))) {`,
        `    & icacls.exe $exePath /grant "*$($sid):RX" /Q | Out-Null`,
        `    if ($LASTEXITCODE -eq 0) { $grantedProbeExe = $true }`,
        `  }`,
        `  [string[]]$envArr = @(`,
        `    'SystemRoot=${(process.env.SystemRoot || 'C:\\Windows').replace(/'/g, "''")}',`,
        `    'SystemDrive=${(process.env.SystemDrive || 'C:').replace(/'/g, "''")}',`,
        `    'WINDIR=${(process.env.WINDIR || 'C:\\Windows').replace(/'/g, "''")}',`,
        `    'LOCALAPPDATA=${probeLocal.replace(/'/g, "''")}',`,
        `    'APPDATA=${probeRoaming.replace(/'/g, "''")}',`,
        `    'USERPROFILE=${probeWork.replace(/'/g, "''")}'`,
        `  )`,
        `  $res = [AgentOsAppContainerRunner]::RunInProfile('${profileName}', '${resolved.applicationPath.replace(/'/g, "''")}', '${resolved.commandLine.replace(/'/g, "''")}', $work, $envArr, 8000, 8, [uint64](256*1024*1024), $null)`,
        `  if ($res[0] -eq '0' -and $res[1] -eq '0' -and $res[2] -eq '0') { Write-Output "VERIFIED:$sid" } else { throw "Probe exit=$($res[2]) stderr=$($res[4])" }`,
        `} finally {`,
        `  if ($sid) {`,
        `    & icacls.exe $work /remove "*$($sid)" /Q 2>$null | Out-Null`,
        `    if ($grantedProbeExe) { & icacls.exe $exePath /remove "*$($sid)" /Q 2>$null | Out-Null }`,
        `  }`,
        `  [AgentOsAppContainerRunner]::DeleteProfile('${profileName}')`,
        `}`,
      ].join('\n'),
      'utf8',
    );
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psFile],
      { encoding: 'utf8', stdio: 'pipe', windowsHide: true, timeout: 15_000, env: cleanWindowsPowerShellEnv() },
    ).trim();
    if (/^VERIFIED:S-1-15-2-/.test(out)) {
      appContainerSupported = true;
      probeNote = `Windows AppContainer+Job Object launch verified (${out.slice(9, 29)}…) with zero network capability SIDs + Job Object enforcement.`;
    } else {
      probeNote = `AppContainer launch probe did not verify confinement.`;
    }
  } catch (err) {
    probeNote = `AppContainer launch probe failed (${(err instanceof Error ? err.message : String(err)).slice(0, 180)}).`;
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }

  // NEVER silently fall back to container/WSL on probe! Only report windows-appcontainer-job when verified.
  const report: WindowsSandboxBoundaryReport = appContainerSupported
    ? {
        platform: 'win32',
        driver: 'windows-appcontainer-job',
        available: true,
        filesystemReadConfined: true,
        filesystemWriteConfined: true,
        networkEgressConfined: true,
        processTreeKillGuaranteed: true,
        credentialEnvScrubbed: true,
        appContainerSupported: true,
        containerRuntime,
        wslAvailable,
        detail: probeNote,
      }
    : {
        platform: 'win32',
        driver: 'unavailable',
        available: false,
        filesystemReadConfined: false,
        filesystemWriteConfined: false,
        networkEgressConfined: false,
        processTreeKillGuaranteed: false,
        credentialEnvScrubbed: true,
        appContainerSupported: false,
        containerRuntime,
        wslAvailable,
        detail: `${probeNote} Strict Windows confinement fails closed (${WINDOWS_STRICT_SANDBOX_UNAVAILABLE_CODE}); Job Objects alone are never claimed as read/egress isolation and WSL/containers are never substituted silently.`,
      };

  cachedAppContainerProbe = report;
  return { ...report };
}

function isInsideOrEqualWin(parentDir: string, candidate: string): boolean {
  const p = resolve(parentDir).toLowerCase();
  const c = resolve(candidate).toLowerCase();
  const rel = relative(p, c);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function realOrResolved(p: string): string {
  const abs = resolve(p);
  try {
    const lst = lstatSync(abs);
    if (lst.isSymbolicLink()) {
      if (existsSync(abs)) return realpathSync.native(abs);
      const lt = readlinkSync(abs);
      return realOrResolved(isAbsolute(lt) ? resolve(lt) : resolve(dirname(abs), lt));
    }
    return realpathSync.native(abs);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code && code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw err;
    }
  }
  const missingTail: string[] = [];
  let cursor = abs;
  while (true) {
    let lst: ReturnType<typeof lstatSync> | null = null;
    try { lst = lstatSync(cursor); } catch { lst = null; }
    if (lst) {
      if (lst.isSymbolicLink()) {
        const realBase = existsSync(cursor)
          ? realpathSync.native(cursor)
          : realOrResolved((() => {
              const lt = readlinkSync(cursor);
              return isAbsolute(lt) ? resolve(lt) : resolve(dirname(cursor), lt);
            })());
        return join(realBase, ...missingTail);
      }
      return join(realpathSync.native(cursor), ...missingTail);
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missingTail.unshift(relative(parent, cursor));
    cursor = parent;
  }
  return join(cursor, ...missingTail);
}

/**
 * Executes a command inside a genuine Windows AppContainer + Job Object boundary (or explicit
 * Tier-2 container when explicitly requested). Fails closed with `WINDOWS_STRICT_SANDBOX_UNAVAILABLE`
 * if genuine enforcement is unavailable or an unsupported scope is requested.
 */
export async function runInWindowsAppContainer(
  opts: WindowsAppContainerRunOptions,
): Promise<WindowsAppContainerRunResult> {
  const boundary = probeWindowsSandboxBoundary({
    forceUnavailable: opts.forceUnavailable,
  });

  if (opts.signal?.aborted) {
    return {
      ok: false,
      exitCode: null,
      timedOut: false,
      cancelled: true,
      stdout: '',
      stderr: 'Windows sandbox execution aborted before launch.',
      driver: boundary.driver,
      boundary,
      errorCode: 'WINDOWS_SANDBOX_LAUNCH_FAILED',
    };
  }

  if (opts.preferredDriver === 'wsl2') {
    return {
      ok: false,
      exitCode: null,
      timedOut: false,
      stdout: '',
      stderr: `${WINDOWS_STRICT_SANDBOX_UNAVAILABLE_CODE}: WSL2 driver is not permitted as a strict confinement substitute; use native Windows AppContainer or explicit hardened container.`,
      driver: 'unavailable',
      boundary: { ...boundary, driver: 'unavailable', available: false },
      errorCode: WINDOWS_STRICT_SANDBOX_UNAVAILABLE_CODE,
    };
  }

  if (opts.preferredDriver === 'container') {
    const rt = boundary.containerRuntime;
    if (!rt) {
      return {
        ok: false,
        exitCode: null,
        timedOut: false,
        stdout: '',
        stderr: `${WINDOWS_STRICT_SANDBOX_UNAVAILABLE_CODE}: Tier-2 container driver requested on Windows, but no Docker/Podman/nerdctl runtime is installed.`,
        driver: 'unavailable',
        boundary: { ...boundary, driver: 'unavailable', available: false },
        errorCode: WINDOWS_STRICT_SANDBOX_UNAVAILABLE_CODE,
      };
    }
    const workDirContainer = realOrResolved(opts.workspaceDir);
    if (opts.writablePaths && opts.writablePaths.length > 0 && !opts.writablePaths.some((w) => realOrResolved(isAbsolute(w) ? w : resolve(workDirContainer, w)).toLowerCase() === workDirContainer.toLowerCase())) {
      return {
        ok: false,
        exitCode: null,
        timedOut: false,
        stdout: '',
        stderr: `${WINDOWS_STRICT_SANDBOX_UNAVAILABLE_CODE}: Narrowed writablePaths subpaths are not supported by the container driver; use native Windows AppContainer.`,
        driver: 'unavailable',
        boundary: { ...boundary, driver: 'unavailable', available: false },
        errorCode: WINDOWS_STRICT_SANDBOX_UNAVAILABLE_CODE,
      };
    }
    const containerSecrets = opts.secretPaths ?? (existsSync(workDirContainer) ? listWorkspaceSecretPaths(workDirContainer) : []);
    const emptyMaskDir = containerSecrets.some((s) => s.kind === 'file')
      ? mkdtempSync(join(tmpdir(), 'aos-cmask-'))
      : null;
    const emptyMaskFile = emptyMaskDir ? join(emptyMaskDir, 'empty') : undefined;
    if (emptyMaskFile) writeFileSync(emptyMaskFile, '', { encoding: 'utf8', mode: 0o400 });
    const secretMasks: Array<{ inContainerPath: string; kind: 'file' | 'dir'; emptyHostFile?: string }> = [];
    for (const s of containerSecrets) {
      const absS = realOrResolved(s.path);
      const relS = relative(workDirContainer, absS).replace(/\\/g, '/');
      if (!relS || relS === '..' || relS.startsWith('../') || isAbsolute(relS)) continue;
      secretMasks.push({
        inContainerPath: `/workspace/${relS}`,
        kind: s.kind,
        ...(s.kind === 'file' && emptyMaskFile ? { emptyHostFile: emptyMaskFile } : {}),
      });
    }
    const args = buildStrictContainerArgs({
      runtime: rt,
      taskId: `aos-win-${randomBytes(4).toString('hex')}`,
      image: opts.containerImage ?? 'node:22-alpine',
      sandboxWorkDir: workDirContainer,
      command: [opts.command, ...opts.args],
      allowNetwork: false,
      readOnlyWorkspace: Boolean(opts.readOnlyWorkspace || (opts.writablePaths && opts.writablePaths.length === 0)),
      secretMasks,
    });
    return new Promise<WindowsAppContainerRunResult>((resolveRes) => {
      const child = spawn(rt, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let cancelled = false;
      const cleanupMask = () => {
        if (emptyMaskDir) {
          try { rmSync(emptyMaskDir, { recursive: true, force: true }); } catch {}
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGKILL'); } catch {}
      }, Math.max(500, opts.timeoutMs ?? 30_000));
      const onAbort = () => {
        cancelled = true;
        try { child.kill('SIGKILL'); } catch {}
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout?.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
      child.stderr?.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
      child.on('close', (code) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        cleanupMask();
        resolveRes({
          ok: !timedOut && !cancelled && code === 0,
          exitCode: code,
          timedOut,
          cancelled,
          stdout: redactSensitiveText(stdout).text,
          stderr: redactSensitiveText(stderr).text,
          driver: 'windows-tier2-container',
          boundary: { ...boundary, driver: 'windows-tier2-container', available: true },
        });
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        cleanupMask();
        resolveRes({
          ok: false,
          exitCode: 1,
          timedOut: false,
          cancelled,
          stdout: '',
          stderr: redactSensitiveText(err.message).text,
          driver: 'windows-tier2-container',
          boundary,
          errorCode: 'WINDOWS_SANDBOX_LAUNCH_FAILED',
        });
      });
    });
  }

  if (!boundary.appContainerSupported) {
    return {
      ok: false,
      exitCode: null,
      timedOut: false,
      stdout: '',
      stderr: `${WINDOWS_STRICT_SANDBOX_UNAVAILABLE_CODE}: ${boundary.detail}`,
      driver: 'unavailable',
      boundary,
      errorCode: WINDOWS_STRICT_SANDBOX_UNAVAILABLE_CODE,
    };
  }

  const workDir = realOrResolved(opts.workspaceDir);
  mkdirSync(workDir, { recursive: true });

  // Resolve normal PATH-based CLI executables (including .exe / .cmd / .bat) relative to workspaceDir cleanly
  const resolvedExe = resolveWindowsExecutable(
    opts.command,
    opts.args,
    opts.env.PATH || opts.env.Path || process.env.PATH || '',
    process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
    workDir,
  );
  if (!resolvedExe) {
    return {
      ok: false,
      exitCode: null,
      timedOut: false,
      stdout: '',
      stderr: `WINDOWS_SANDBOX_LAUNCH_FAILED: Executable "${opts.command}" was not found on PATH or is not an executable binary.`,
      driver: 'windows-appcontainer-job',
      boundary,
      errorCode: 'WINDOWS_SANDBOX_LAUNCH_FAILED',
    };
  }

  // Compute exact writable directory set vs read-only workspace
  const rawWritable =
    opts.writablePaths !== undefined
      ? opts.writablePaths
      : opts.readOnlyWorkspace
        ? []
        : [workDir];
  const validatedWritableDirs: string[] = [];
  let fullWorkspaceWritable = false;
  for (const wp of rawWritable) {
    const abs = realOrResolved(isAbsolute(wp) ? wp : resolve(workDir, wp));
    if (!isInsideOrEqualWin(workDir, abs)) {
      return {
        ok: false,
        exitCode: null,
        timedOut: false,
        stdout: '',
        stderr: `WINDOWS_SANDBOX_LAUNCH_FAILED: Writable path "${wp}" resolves outside workspace "${workDir}".`,
        driver: 'windows-appcontainer-job',
        boundary,
        errorCode: 'WINDOWS_SANDBOX_LAUNCH_FAILED',
      };
    }
    if (abs.toLowerCase() === workDir.toLowerCase()) {
      fullWorkspaceWritable = true;
    } else {
      validatedWritableDirs.push(abs);
    }
  }

  const stageDir = mkdtempSync(join(tmpdir(), 'aos-win-ac-'));
  // Lock down stageDir to owner-only DACL BEFORE writing payload.json / runner.cs / run.ps1 (eliminates pre-lockdown TOCTOU!)
  try {
    execFileSync(
      'icacls.exe',
      [stageDir, '/inheritance:r', '/grant:r', `${process.env.USERNAME || 'CURRENT_USER'}:(OI)(CI)F`, '/Q'],
      { stdio: 'pipe', windowsHide: true, timeout: 5_000 },
    );
  } catch {
    // PowerShell lockDownOwnerOnlyDirScript enforces exact owner SID right after launch as well
  }
  const sandboxRuntimeHome = join(stageDir, 'ac-home');
  const sandboxLocalAppData = join(sandboxRuntimeHome, 'AppData', 'Local');
  const sandboxRoamingAppData = join(sandboxRuntimeHome, 'AppData', 'Roaming');
  const sandboxTmpDir = join(sandboxRuntimeHome, 'tmp');
  mkdirSync(sandboxLocalAppData, { recursive: true });
  mkdirSync(sandboxRoamingAppData, { recursive: true });
  mkdirSync(sandboxTmpDir, { recursive: true });

  const profileName = `AgentOS.Run.${randomBytes(6).toString('hex')}`;
  const csFile = join(stageDir, 'runner.cs');
  const psFile = join(stageDir, 'run.ps1');
  const payloadFile = join(stageDir, 'payload.json');
  const outFile = join(stageDir, 'result.json');
  const cancelFile = join(stageDir, 'cancel.flag');

  const secrets = opts.secretPaths ?? (existsSync(workDir) ? listWorkspaceSecretPaths(workDir) : []);
  const secretAbsPaths = Array.from(new Set(secrets.map((s) => realOrResolved(s.path)))).filter((p) => existsSync(p));

  const winEnv: Record<string, string> = {
    SystemRoot: process.env.SystemRoot || 'C:\\Windows',
    SystemDrive: process.env.SystemDrive || 'C:',
    WINDIR: process.env.WINDIR || 'C:\\Windows',
    ...opts.env,
    // Keep AppContainer runtime home/temp inside the per-run isolated home so read-only workspaces stay strictly read-only
    HOME: sandboxRuntimeHome,
    USERPROFILE: sandboxRuntimeHome,
    LOCALAPPDATA: sandboxLocalAppData,
    APPDATA: sandboxRoamingAppData,
    TMP: sandboxTmpDir,
    TEMP: sandboxTmpDir,
    TMPDIR: sandboxTmpDir,
  };
  const envEntries = Object.entries(winEnv)
    .sort(([a], [b]) => a.toUpperCase().localeCompare(b.toUpperCase()))
    .map(([k, v]) => `${k}=${v}`);

  const leaseDir = join(process.env.LOCALAPPDATA || tmpdir(), 'AgentOS', 'win-acl-leases');
  mkdirSync(leaseDir, { recursive: true });
  const wsHash = createHash('sha256').update(workDir.toLowerCase()).digest('hex').slice(0, 24);
  const leaseFile = join(leaseDir, `${wsHash}.json`);
  const mutexName = `Local\\AgentOS_WinACL_${wsHash}`;
  const runId = randomBytes(8).toString('hex');

  writeFileSync(csFile, APPCONTAINER_CSHARP_HELPER, 'utf8');
  writeFileSync(
    payloadFile,
    JSON.stringify({
      runId,
      leaseFile,
      mutexName,
      profileName,
      workDir,
      sandboxRuntimeHome,
      fullWorkspaceWritable,
      writableDirs: validatedWritableDirs,
      exeFile: resolvedExe.resolvedPath,
      applicationPath: resolvedExe.applicationPath,
      secretPaths: secretAbsPaths,
      cmdLine: resolvedExe.commandLine,
      envEntries,
      timeoutMs: Math.max(500, opts.timeoutMs ?? 30_000),
      maxProcesses: Math.max(4, opts.maxProcesses ?? 32),
      memoryLimitBytes: Math.max(64, opts.memoryLimitMb ?? 512) * 1024 * 1024,
      cancelFile,
    }),
    'utf8',
  );

  // PowerShell orchestrator:
  // 1. Locks down stageDir to owner-only DACL (so AppContainer & other users cannot read payload/scripts).
  // 2. Acquires a per-workspace Windows Named Mutex + durable ref-counted lease file (crash & concurrency safe):
  //    - Recovers any stale/dead PIDs from crashed prior runs.
  //    - For every secretPath (file or dir), captures its EXACT original DACL SDDL before touching it,
  //      enables inheritance protection while copying ALL original user/custom ACEs, and strips only
  //      AppContainer/package SIDs (`S-1-15-2-*`) so workDir/writableDirs grants can NEVER inherit onto secrets!
  //    - NEVER calls `icacls /reset` and NEVER weakens or destroys user/custom ACEs.
  // 3. Grants ephemeral AppContainer SID RX (or M if fullWorkspaceWritable) on workDir, M ONLY on
  //    narrowed writableDirs & sandboxRuntimeHome, and RX ONLY on the single exeFile if outside system dirs.
  // 4. Spawns inside AppContainer + Job Object with live cancellation polling.
  // 5. In `finally` (under the same Named Mutex): removes ephemeral SID grants, prunes dead runs, and when
  //    zero active runs remain restores every secretPath's EXACT original DACL SDDL byte-for-byte via
  //    `[System.IO.File|Directory]::SetAccessControl` (no SeSecurityPrivilege required)!
  const psScript = [
    `$ErrorActionPreference = 'Stop'`,
    `$stageRoot = '${stageDir.replace(/'/g, "''")}'`,
    lockDownOwnerOnlyDirScript('$stageRoot'),
    `$leaseRoot = '${leaseDir.replace(/'/g, "''")}'`,
    lockDownOwnerOnlyDirScript('$leaseRoot'),
    `$cfg = Get-Content -Raw -Encoding UTF8 -Path '${payloadFile.replace(/'/g, "''")}' | ConvertFrom-Json`,
    `Add-Type -Path '${csFile.replace(/'/g, "''")}'`,
    `function Get-ExactDaclSddl([string]$p, [bool]$isDir) {`,
    `  $sec = if ($isDir) { [System.IO.Directory]::GetAccessControl($p, [System.Security.AccessControl.AccessControlSections]::Access) } else { [System.IO.File]::GetAccessControl($p, [System.Security.AccessControl.AccessControlSections]::Access) }`,
    `  return $sec.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::Access)`,
    `}`,
    `function Restore-ExactDaclSddl([string]$p, [bool]$isDir, [string]$daclSddl) {`,
    `  if (-not (Test-Path -LiteralPath $p)) { return }`,
    `  if ($isDir) {`,
    `    $sec = New-Object System.Security.AccessControl.DirectorySecurity`,
    `    $sec.SetSecurityDescriptorSddlForm($daclSddl, [System.Security.AccessControl.AccessControlSections]::Access)`,
    `    [System.IO.Directory]::SetAccessControl($p, $sec)`,
    `  } else {`,
    `    $sec = New-Object System.Security.AccessControl.FileSecurity`,
    `    $sec.SetSecurityDescriptorSddlForm($daclSddl, [System.Security.AccessControl.AccessControlSections]::Access)`,
    `    [System.IO.File]::SetAccessControl($p, $sec)`,
    `  }`,
    `}`,
    `function Protect-SecretFromAppContainer([string]$p, [bool]$isDir) {`,
    `  # Snapshot BOTH explicit and inherited rules in memory, disable inheritance purging inherited rules,`,
    `  # and re-add EVERY non-AppContainer (non-S-1-15-2-*) rule atomically so inherited ALL APPLICATION PACKAGES`,
    `  # or concurrent AppContainer SIDs are NEVER frozen onto the secret!`,
    `  $cur = if ($isDir) { [System.IO.Directory]::GetAccessControl($p, [System.Security.AccessControl.AccessControlSections]::Access) } else { [System.IO.File]::GetAccessControl($p, [System.Security.AccessControl.AccessControlSections]::Access) }`,
    `  $allRules = @($cur.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))`,
    `  $fresh = if ($isDir) { New-Object System.Security.AccessControl.DirectorySecurity } else { New-Object System.Security.AccessControl.FileSecurity }`,
    `  $fresh.SetAccessRuleProtection($true, $false)`,
    `  foreach ($r in $allRules) {`,
    `    if ($r.IdentityReference.Value -like 'S-1-15-2-*') { continue }`,
    `    $copy = New-Object System.Security.AccessControl.FileSystemAccessRule($r.IdentityReference, $r.FileSystemRights, $r.InheritanceFlags, $r.PropagationFlags, $r.AccessControlType)`,
    `    $fresh.AddAccessRule($copy)`,
    `  }`,
    `  if ($isDir) { [System.IO.Directory]::SetAccessControl($p, $fresh) } else { [System.IO.File]::SetAccessControl($p, $fresh) }`,
    `}`,
    `function Read-Lease([string]$lf) {`,
    `  if (-not (Test-Path -LiteralPath $lf)) { return @{ activeRuns = @(); protectedSecrets = @{} } }`,
    `  try {`,
    `    $raw = Get-Content -Raw -Encoding UTF8 -LiteralPath $lf | ConvertFrom-Json`,
    `    $runs = @()`,
    `    if ($raw.activeRuns) { foreach ($r in $raw.activeRuns) { $runs += $r } }`,
    `    $secMap = @{}`,
    `    if ($raw.protectedSecrets) {`,
    `      foreach ($prop in $raw.protectedSecrets.PSObject.Properties) { $secMap[$prop.Name] = $prop.Value }`,
    `    }`,
    `    return @{ activeRuns = $runs; protectedSecrets = $secMap }`,
    `  } catch { return @{ activeRuns = @(); protectedSecrets = @{} } }`,
    `}`,
    `function Write-Lease([string]$lf, $leaseObj) {`,
    `  $tmpLf = "$lf.$PID.tmp"`,
    `  $leaseObj | ConvertTo-Json -Depth 6 -Compress | Set-Content -Encoding UTF8 -LiteralPath $tmpLf`,
    `  Move-Item -Force -LiteralPath $tmpLf -Destination $lf`,
    `}`,
    `function Prune-DeadRuns($leaseObj) {`,
    `  $live = @()`,
    `  foreach ($r in $leaseObj.activeRuns) {`,
    `    $procAlive = $false`,
    `    try { $null = Get-Process -Id ([int]$r.pid) -ErrorAction Stop; $procAlive = $true } catch { $procAlive = $false }`,
    `    if ($procAlive) {`,
    `      $live += $r`,
    `    } else {`,
    `      if ($r.sid) {`,
    `        if ($r.workDir -and (Test-Path -LiteralPath $r.workDir)) { & icacls.exe $r.workDir /remove "*$($r.sid)" /Q 2>$null | Out-Null }`,
    `        if ($r.writableDirs) { foreach ($w in $r.writableDirs) { if (Test-Path -LiteralPath $w) { & icacls.exe $w /remove "*$($r.sid)" /Q 2>$null | Out-Null } } }`,
    `        if ($r.exeFile -and (Test-Path -LiteralPath $r.exeFile)) { & icacls.exe $r.exeFile /remove "*$($r.sid)" /Q 2>$null | Out-Null }`,
    `      }`,
    `      if ($r.profileName) { [AgentOsAppContainerRunner]::DeleteProfile([string]$r.profileName) }`,
    `    }`,
    `  }`,
    `  $leaseObj.activeRuns = $live`,
    `}`,
    `function With-AclMutex([string]$mName, [scriptblock]$body) {`,
    `  $mtx = New-Object System.Threading.Mutex($false, $mName)`,
    `  $locked = $false`,
    `  try {`,
    `    try { $locked = $mtx.WaitOne(15000) } catch [System.Threading.AbandonedMutexException] { $locked = $true }`,
    `    if (-not $locked) { throw "Timed out acquiring Windows ACL lease mutex." }`,
    `    & $body`,
    `  } finally {`,
    `    if ($locked) { try { $mtx.ReleaseMutex() } catch {} }`,
    `    $mtx.Dispose()`,
    `  }`,
    `}`,
    `$sid = $null`,
    // With-AclMutex invokes a child scope. Keep successful grants visible to finally.
    `$grants = @{ exe = $false; paths = @() }`,
    `try {`,
    `  $sid = [AgentOsAppContainerRunner]::CreateProfileAndGetSid($cfg.profileName)`,
    `  # Perform secret protection AND workDir/writableDirs grants atomically inside With-AclMutex so`,
    `  # concurrent runs can never inherit or freeze another run's SID onto any protected secret!`,
    `  With-AclMutex $cfg.mutexName {`,
    `    $lease = Read-Lease $cfg.leaseFile`,
    `    Prune-DeadRuns $lease`,
    `    foreach ($sp in $cfg.secretPaths) {`,
    `      if (Test-Path -LiteralPath $sp) {`,
    `        $isDir = [bool](Test-Path -LiteralPath $sp -PathType Container)`,
    `        $key = $sp.ToLowerInvariant()`,
    `        if (-not $lease.protectedSecrets.ContainsKey($key)) {`,
    `          $origDacl = Get-ExactDaclSddl $sp $isDir`,
    `          $lease.protectedSecrets[$key] = @{ path = $sp; isDir = $isDir; origDacl = $origDacl }`,
    `          Write-Lease $cfg.leaseFile $lease`,
    `        }`,
    `        Protect-SecretFromAppContainer $sp $isDir`,
    `      }`,
    `    }`,
    `    $normExeCheck = if ($cfg.exeFile) { $cfg.exeFile.ToLowerInvariant() } else { '' }`,
    `    $willGrantExe = ($cfg.exeFile -and (Test-Path -LiteralPath $cfg.exeFile) -and (-not ($normExeCheck.StartsWith('c:\\program files') -or $normExeCheck.StartsWith('c:\\windows'))))`,
    `    $lease.activeRuns += @{ runId = $cfg.runId; pid = $PID; sid = $sid; profileName = $cfg.profileName; workDir = $cfg.workDir; writableDirs = @($cfg.writableDirs); exeFile = $(if ($willGrantExe) { $cfg.exeFile } else { $null }) }`,
    `    Write-Lease $cfg.leaseFile $lease`,
    `    $wsPerm = if ($cfg.fullWorkspaceWritable) { '(OI)(CI)M' } else { '(OI)(CI)RX' }`,
    `    & icacls.exe $cfg.workDir /grant "*$($sid):$wsPerm" /Q | Out-Null`,
    `    if ($LASTEXITCODE -ne 0) { throw "Failed to grant workspace ACL for AppContainer SID." }`,
    `    & icacls.exe $cfg.sandboxRuntimeHome /grant "*$($sid):(OI)(CI)M" /Q | Out-Null`,
    `    if ($LASTEXITCODE -ne 0) { throw "Failed to grant sandbox runtime home ACL." }`,
    `    foreach ($wd in $cfg.writableDirs) {`,
    `      if (-not (Test-Path -LiteralPath $wd)) { New-Item -ItemType Directory -Path $wd -Force | Out-Null }`,
    // File ACLs cannot have object/container inheritance flags. Never widen a file grant to its parent.
    `      $perm = if (Test-Path -LiteralPath $wd -PathType Container) { '(OI)(CI)M' } else { 'M' }`,
    `      & icacls.exe $wd /grant "*$($sid):$perm" /Q | Out-Null`,
    `      if ($LASTEXITCODE -ne 0) { throw "Failed to grant narrowed writable path ACL: $wd" }`,
    `      $grants.paths += $wd`,
    `    }`,
    `    if ($willGrantExe) {`,
    `      & icacls.exe $cfg.exeFile /grant "*$($sid):RX" /Q | Out-Null`,
    `      if ($LASTEXITCODE -ne 0) { throw "Failed to grant executable file RX ACL: $($cfg.exeFile)" }`,
    `      $grants.exe = $true`,
    `    }`,
    `  }`,
    `  [string[]]$envArr = @($cfg.envEntries)`,
    `  $res = [AgentOsAppContainerRunner]::RunInProfile($cfg.profileName, $cfg.applicationPath, $cfg.cmdLine, $cfg.workDir, $envArr, [int]$cfg.timeoutMs, [uint32]$cfg.maxProcesses, [uint64]$cfg.memoryLimitBytes, $cfg.cancelFile)`,
    `  $obj = [ordered]@{ ok = ($res[0] -eq '0' -and $res[1] -eq '0' -and $res[2] -eq '0'); timedOut = ($res[0] -eq '1'); cancelled = ($res[1] -eq '1'); exitCode = [int]$res[2]; stdout = $res[3]; stderr = $res[4] }`,
    `  $obj | ConvertTo-Json -Compress | Set-Content -Encoding UTF8 -Path '${outFile.replace(/'/g, "''")}'`,
    `} finally {`,
    `  try {`,
    `    With-AclMutex $cfg.mutexName {`,
    `      if ($sid) {`,
    `        foreach ($wd in $grants.paths) {`,
    `          if (Test-Path -LiteralPath $wd) { & icacls.exe $wd /remove "*$($sid)" /Q 2>$null | Out-Null }`,
    `        }`,
    `        & icacls.exe $cfg.workDir /remove "*$($sid)" /Q 2>$null | Out-Null`,
    `        if ($grants.exe -and $cfg.exeFile -and (Test-Path -LiteralPath $cfg.exeFile)) {`,
    `          & icacls.exe $cfg.exeFile /remove "*$($sid)" /Q 2>$null | Out-Null`,
    `        }`,
    `      }`,
    `      $lease = Read-Lease $cfg.leaseFile`,
    `      $lease.activeRuns = @($lease.activeRuns | Where-Object { $_.runId -ne $cfg.runId })`,
    `      Prune-DeadRuns $lease`,
    `      if ($lease.activeRuns.Count -eq 0) {`,
    `        foreach ($kv in $lease.protectedSecrets.GetEnumerator()) {`,
    `          $rec = $kv.Value`,
    `          try { Restore-ExactDaclSddl ([string]$rec.path) ([bool]$rec.isDir) ([string]$rec.origDacl) } catch {}`,
    `        }`,
    `        if (Test-Path -LiteralPath $cfg.leaseFile) { Remove-Item -Force -LiteralPath $cfg.leaseFile }`,
    `      } else {`,
    `        Write-Lease $cfg.leaseFile $lease`,
    `      }`,
    `    }`,
    `  } catch {}`,
    `  [AgentOsAppContainerRunner]::DeleteProfile($cfg.profileName)`,
    `}`,
  ].join('\n');
  writeFileSync(psFile, psScript, 'utf8');

  const triggerCancel = () => {
    try {
      writeFileSync(cancelFile, '1', 'utf8');
    } catch {
      // ignore if already cleaned up
    }
  };
  if (opts.signal?.aborted) {
    triggerCancel();
  }
  opts.signal?.addEventListener('abort', triggerCancel, { once: true });

  try {
    return await new Promise<WindowsAppContainerRunResult>((resolveRes) => {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psFile],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: cleanWindowsPowerShellEnv() },
      );
      let psStderr = '';
      child.stderr?.on('data', (d: Buffer) => { psStderr += d.toString('utf8'); });
      child.on('close', () => {
        if (existsSync(outFile)) {
          try {
            const text = readFileSync(outFile, 'utf8').replace(/^\uFEFF/, '');
            const raw = JSON.parse(text) as {
              ok: boolean;
              timedOut: boolean;
              cancelled?: boolean;
              exitCode: number;
              stdout: string;
              stderr: string;
            };
            resolveRes({
              ok: Boolean(raw.ok),
              exitCode: raw.exitCode,
              timedOut: Boolean(raw.timedOut),
              cancelled: Boolean(raw.cancelled),
              stdout: redactSensitiveText(raw.stdout ?? '').text,
              stderr: redactSensitiveText(raw.stderr ?? '').text,
              driver: 'windows-appcontainer-job',
              boundary,
            });
            return;
          } catch {
            // fall through to failure report
          }
        }
        resolveRes({
          ok: false,
          exitCode: 1,
          timedOut: false,
          cancelled: Boolean(opts.signal?.aborted),
          stdout: '',
          stderr: redactSensitiveText(psStderr.trim() || 'Windows AppContainer launch failed.').text,
          driver: 'windows-appcontainer-job',
          boundary,
          errorCode: 'WINDOWS_SANDBOX_LAUNCH_FAILED',
        });
      });
      child.on('error', (err) => {
        resolveRes({
          ok: false,
          exitCode: 1,
          timedOut: false,
          stdout: '',
          stderr: redactSensitiveText(err.message).text,
          driver: 'windows-appcontainer-job',
          boundary,
          errorCode: 'WINDOWS_SANDBOX_LAUNCH_FAILED',
        });
      });
    });
  } finally {
    opts.signal?.removeEventListener('abort', triggerCancel);
    rmSync(stageDir, { recursive: true, force: true });
  }
}
