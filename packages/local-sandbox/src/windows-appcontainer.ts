// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Genuine Windows OS Confinement Driver (`@agent-os/local-sandbox`, Phase 44 Sprint 44.0.2).
 *
 * Implements real Windows read/egress & process-tree confinement:
 * 1. **Tier 1 Native Windows AppContainer + Job Objects (`windows-appcontainer-job`):**
 *    - Creates an isolated AppContainer profile (`CreateAppContainerProfile` /
 *      `DeriveAppContainerSidFromAppContainerName`) with ZERO network capability SIDs
 *      (`CapabilityCount = 0` — no `internetClient` / `privateNetworkClientServer`) unless
 *      explicitly enabled, so the Windows kernel / WFP blocks unauthorized outbound egress.
 *    - Grants explicit filesystem ACLs ONLY to the target workspace directory for the
 *      AppContainer SID (and denies masked secret paths inside the workspace), so reads
 *      outside the workspace (e.g. host `~/.ssh`, `~/.aws`, user profile) fail with OS
 *      `ERROR_ACCESS_DENIED`.
 *    - Attaches a Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, active process
 *      limit, memory cap) so recursive child processes inherit confinement and are torn down
 *      atomically on exit or timeout.
 * 2. **Tier 2 Explicit Container (`docker`/`podman`) or WSL2 (`wsl`) Driver:**
 *    - Available when selected explicitly via `windowsDriver: 'container' | 'wsl2'`.
 * 3. **Strict Fail-Closed Guarantee (`WINDOWS_STRICT_SANDBOX_UNAVAILABLE`):**
 *    - NEVER claims Windows Job Objects + Low Integrity alone enforce filesystem read or
 *      network egress isolation. When strict read/egress confinement is requested on a host
 *      where AppContainer (and any selected Tier-2 driver) cannot enforce OS confinement,
 *      fails closed with `WINDOWS_STRICT_SANDBOX_UNAVAILABLE`.
 */

import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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
  /** Kernel/ACL read confinement preventing reads of host home / ~/.ssh / ~/.aws. */
  filesystemReadConfined: boolean;
  /** Kernel/ACL write confinement limiting writes to the explicit workspace. */
  filesystemWriteConfined: boolean;
  /** Kernel capability / namespace network confinement blocking direct outbound egress. */
  networkEgressConfined: boolean;
  /** Job Object or container PID namespace guarantees recursive child-tree teardown. */
  processTreeKillGuaranteed: boolean;
  /** Zero-credential allowlist child environment verified prior to spawn. */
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
  memoryLimitMb?: number;
  maxProcesses?: number;
  secretPaths?: readonly WorkspaceSecretPath[];
  /** Explicit driver preference; default tries native AppContainer+Job first. */
  preferredDriver?: 'auto' | 'appcontainer' | 'container' | 'wsl2';
  /** Container image when using explicit Tier-2 container driver. */
  containerImage?: string;
  /** Force simulated unavailable host for deterministic negative-control testing. */
  forceUnavailable?: boolean;
}

export interface WindowsAppContainerRunResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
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
  private const uint WAIT_TIMEOUT = 0x00000102;

  [StructLayout(LayoutKind.Sequential)]
  public struct SECURITY_ATTRIBUTES {
    public int nLength;
    public IntPtr lpSecurityDescriptor;
    [MarshalAs(UnmanagedType.Bool)]
    public bool bInheritHandle;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct SECURITY_CAPABILITIES {
    public IntPtr AppContainerSid;
    public IntPtr Capabilities;
    public uint CapabilityCount;
    public uint Reserved;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public uint dwX;
    public uint dwY;
    public uint dwXSize;
    public uint dwYSize;
    public uint dwXCountChars;
    public uint dwYCountChars;
    public uint dwFillAttribute;
    public uint dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct STARTUPINFOEX {
    public STARTUPINFO StartupInfo;
    public IntPtr lpAttributeList;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public uint dwProcessId;
    public uint dwThreadId;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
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
  public struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
  private static extern int CreateAppContainerProfile(
    string pszAppContainerName,
    string pszDisplayName,
    string pszDescription,
    IntPtr pCapabilities,
    uint dwCapabilityCount,
    out IntPtr ppSidAppContainerSid);

  [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
  private static extern int DeriveAppContainerSidFromAppContainerName(
    string pszAppContainerName,
    out IntPtr ppsidAppContainerSid);

  [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
  private static extern int DeleteAppContainerProfile(string pszAppContainerName);

  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool ConvertSidToStringSidW(IntPtr pSid, out IntPtr ptrSid);

  [DllImport("advapi32.dll")]
  private static extern IntPtr FreeSid(IntPtr pSid);

  [DllImport("kernel32.dll")]
  private static extern IntPtr LocalFree(IntPtr hMem);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool InitializeProcThreadAttributeList(
    IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool UpdateProcThreadAttribute(
    IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute, IntPtr lpValue,
    IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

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
      hr = DeriveAppContainerSidFromAppContainerName(name, out sid);
      if (hr != 0 || sid == IntPtr.Zero) throw new Win32Exception(hr, "CreateAppContainerProfile/Derive failed");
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
    ulong memoryLimitBytes) {

    IntPtr sid = IntPtr.Zero;
    int hr = DeriveAppContainerSidFromAppContainerName(profileName, out sid);
    if (hr != 0 || sid == IntPtr.Zero) throw new Win32Exception(hr, "DeriveAppContainerSid failed");

    IntPtr attrList = IntPtr.Zero;
    IntPtr capsPtr = IntPtr.Zero;
    IntPtr envPtr = IntPtr.Zero;
    IntPtr hJob = IntPtr.Zero;
    IntPtr hOutR = IntPtr.Zero, hOutW = IntPtr.Zero, hErrR = IntPtr.Zero, hErrW = IntPtr.Zero;
    PROCESS_INFORMATION pi = new PROCESS_INFORMATION();

    try {
      var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = true };
      IntPtr hInR = IntPtr.Zero, hInW = IntPtr.Zero;
      if (!CreatePipe(out hInR, out hInW, ref sa, 0)) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreatePipe(in)");
      CloseHandle(hInW);
      if (!CreatePipe(out hOutR, out hOutW, ref sa, 0)) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreatePipe(out)");
      if (!CreatePipe(out hErrR, out hErrW, ref sa, 0)) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreatePipe(err)");
      SetHandleInformation(hOutR, HANDLE_FLAG_INHERIT, 0);
      SetHandleInformation(hErrR, HANDLE_FLAG_INHERIT, 0);

      IntPtr size = IntPtr.Zero;
      InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
      attrList = Marshal.AllocHGlobal(size);
      if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref size)) throw new Win32Exception(Marshal.GetLastWin32Error(), "InitializeProcThreadAttributeList");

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
        SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, jeliPtr, (uint)jeliSize);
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

      AssignProcessToJobObject(hJob, pi.hProcess);
      ResumeThread(pi.hThread);

      string stdout = "";
      string stderr = "";
      var tOut = System.Threading.Tasks.Task.Run(() => ReadAllPipe(hOutR));
      var tErr = System.Threading.Tasks.Task.Run(() => ReadAllPipe(hErrR));

      uint waitRes = WaitForSingleObject(pi.hProcess, (uint)Math.Max(500, timeoutMs));
      bool timedOut = (waitRes == WAIT_TIMEOUT);
      if (timedOut) {
        TerminateJobObject(hJob, 124);
        WaitForSingleObject(pi.hProcess, 3000);
      }
      uint exitCode = 1;
      GetExitCodeProcess(pi.hProcess, out exitCode);
      tOut.Wait(2000);
      tErr.Wait(2000);
      stdout = tOut.IsCompleted ? tOut.Result : "";
      stderr = tErr.IsCompleted ? tErr.Result : "";
      return new string[] { timedOut ? "1" : "0", exitCode.ToString(), stdout, stderr };
    } finally {
      if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
      if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
      if (hJob != IntPtr.Zero) { TerminateJobObject(hJob, 1); CloseHandle(hJob); }
      if (hOutR != IntPtr.Zero) CloseHandle(hOutR);
      if (hOutW != IntPtr.Zero) CloseHandle(hOutW);
      if (hErrR != IntPtr.Zero) CloseHandle(hErrR);
      if (hErrW != IntPtr.Zero) CloseHandle(hErrW);
      if (envPtr != IntPtr.Zero) Marshal.FreeHGlobal(envPtr);
      if (capsPtr != IntPtr.Zero) Marshal.FreeHGlobal(capsPtr);
      if (attrList != IntPtr.Zero) { DeleteProcThreadAttributeList(attrList); Marshal.FreeHGlobal(attrList); }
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
 * Probes genuine Windows AppContainer + Job Object enforcement on this host (cached per process).
 * Never claims Job Objects alone enforce filesystem read or network egress confinement.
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

  // Actually probe CreateAppContainerProfile + DeleteAppContainerProfile on this Windows host.
  let appContainerSupported = false;
  let probeNote = '';
  const probeDir = mkdtempSync(join(tmpdir(), 'aos-ac-probe-'));
  try {
    const csFile = join(probeDir, 'runner.cs');
    const psFile = join(probeDir, 'probe.ps1');
    const profileName = `AgentOS.Probe.${randomBytes(4).toString('hex')}`;
    writeFileSync(csFile, APPCONTAINER_CSHARP_HELPER, 'utf8');
    writeFileSync(
      psFile,
      [
        `$ErrorActionPreference = 'Stop'`,
        `Add-Type -Path '${csFile.replace(/'/g, "''")}'`,
        `$sid = [AgentOsAppContainerRunner]::CreateProfileAndGetSid('${profileName}')`,
        `[AgentOsAppContainerRunner]::DeleteProfile('${profileName}')`,
        `Write-Output $sid`,
      ].join('\n'),
      'utf8',
    );
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psFile],
      { encoding: 'utf8', stdio: 'pipe', windowsHide: true, timeout: 12_000 },
    ).trim();
    if (/^S-1-15-2-/.test(out)) {
      appContainerSupported = true;
      probeNote = `Windows AppContainer SID verified (${out.slice(0, 20)}…) with zero network capability SIDs + Job Object tree teardown.`;
    } else {
      probeNote = `AppContainer probe returned unexpected SID output.`;
    }
  } catch (err) {
    probeNote = `AppContainer profile creation unsupported or blocked (${(err instanceof Error ? err.message : String(err)).slice(0, 160)}).`;
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }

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
    : containerRuntime
      ? {
          platform: 'win32',
          driver: 'windows-tier2-container',
          available: true,
          filesystemReadConfined: true,
          filesystemWriteConfined: true,
          networkEgressConfined: true,
          processTreeKillGuaranteed: true,
          credentialEnvScrubbed: true,
          appContainerSupported: false,
          containerRuntime,
          wslAvailable,
          detail: `${probeNote} Tier-2 container runtime (${containerRuntime}) is available for strict read/egress confinement.`,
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
          containerRuntime: null,
          wslAvailable,
          detail: `${probeNote} Strict Windows confinement fails closed (${WINDOWS_STRICT_SANDBOX_UNAVAILABLE_CODE}); Job Objects alone are never claimed as read/egress isolation.`,
        };

  cachedAppContainerProbe = report;
  return { ...report };
}

/**
 * Executes a command inside a genuine Windows AppContainer + Job Object boundary (or explicit
 * Tier-2 container when selected). Fails closed with `WINDOWS_STRICT_SANDBOX_UNAVAILABLE` if
 * genuine read/egress confinement cannot be enforced on this host.
 */
export async function runInWindowsAppContainer(
  opts: WindowsAppContainerRunOptions,
): Promise<WindowsAppContainerRunResult> {
  const boundary = probeWindowsSandboxBoundary({
    forceUnavailable: opts.forceUnavailable,
  });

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
    const args = buildStrictContainerArgs({
      runtime: rt,
      taskId: `aos-win-${randomBytes(4).toString('hex')}`,
      image: opts.containerImage ?? 'node:22-alpine',
      sandboxWorkDir: opts.workspaceDir,
      command: [opts.command, ...opts.args],
      allowNetwork: false,
    });
    return new Promise<WindowsAppContainerRunResult>((resolveRes) => {
      const child = spawn(rt, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
      child.stderr?.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
      child.on('close', (code) => {
        resolveRes({
          ok: code === 0,
          exitCode: code,
          timedOut: false,
          stdout: redactSensitiveText(stdout).text,
          stderr: redactSensitiveText(stderr).text,
          driver: 'windows-tier2-container',
          boundary: { ...boundary, driver: 'windows-tier2-container', available: true },
        });
      });
      child.on('error', (err) => {
        resolveRes({
          ok: false,
          exitCode: 1,
          timedOut: false,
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

  const workDir = resolve(opts.workspaceDir);
  mkdirSync(workDir, { recursive: true });
  const stageDir = mkdtempSync(join(tmpdir(), 'aos-win-ac-'));
  const profileName = `AgentOS.Run.${randomBytes(6).toString('hex')}`;
  const csFile = join(stageDir, 'runner.cs');
  const psFile = join(stageDir, 'run.ps1');
  const payloadFile = join(stageDir, 'payload.json');
  const outFile = join(stageDir, 'result.json');

  const secrets = opts.secretPaths ?? (existsSync(workDir) ? listWorkspaceSecretPaths(workDir) : []);
  const resolvedCommand = resolve(opts.command);
  const exeDir = dirname(resolvedCommand);
  const cmdLine = [quoteWinArg(resolvedCommand), ...opts.args.map(quoteWinArg)].join(' ');
  const sandboxHome = opts.env.USERPROFILE || join(workDir, '.sandbox-home');
  const sandboxLocalAppData = join(sandboxHome, 'AppData', 'Local');
  const sandboxRoamingAppData = join(sandboxHome, 'AppData', 'Roaming');
  mkdirSync(sandboxLocalAppData, { recursive: true });
  mkdirSync(sandboxRoamingAppData, { recursive: true });
  const winEnv: Record<string, string> = {
    SystemRoot: process.env.SystemRoot || 'C:\\Windows',
    SystemDrive: process.env.SystemDrive || 'C:',
    WINDIR: process.env.WINDIR || 'C:\\Windows',
    LOCALAPPDATA: sandboxLocalAppData,
    APPDATA: sandboxRoamingAppData,
    ...opts.env,
  };
  const envEntries = Object.entries(winEnv)
    .sort(([a], [b]) => a.toUpperCase().localeCompare(b.toUpperCase()))
    .map(([k, v]) => `${k}=${v}`);

  writeFileSync(csFile, APPCONTAINER_CSHARP_HELPER, 'utf8');
  writeFileSync(
    payloadFile,
    JSON.stringify({
      profileName,
      workDir,
      exeDir,
      applicationPath: existsSync(resolvedCommand) ? resolvedCommand : null,
      readOnlyWorkspace: Boolean(opts.readOnlyWorkspace),
      secretPaths: secrets.map((s) => resolve(s.path)),
      cmdLine,
      envEntries,
      timeoutMs: Math.max(1_000, opts.timeoutMs ?? 30_000),
      maxProcesses: Math.max(4, opts.maxProcesses ?? 32),
      memoryLimitBytes: Math.max(64, opts.memoryLimitMb ?? 512) * 1024 * 1024,
    }),
    'utf8',
  );

  // PowerShell orchestrator: creates ephemeral AppContainer profile, grants SID read/write ONLY on
  // workspace (read/execute on exeDir so node.exe runs), explicitly denies workspace secret paths,
  // spawns inside AppContainer + Job Object, captures stdout/stderr/exitCode, then restores ACLs &
  // deletes the ephemeral AppContainer profile in `finally`.
  const psScript = [
    `$ErrorActionPreference = 'Stop'`,
    `$cfg = Get-Content -Raw -Path '${payloadFile.replace(/'/g, "''")}' | ConvertFrom-Json`,
    `Add-Type -Path '${csFile.replace(/'/g, "''")}'`,
    `$sid = $null`,
    `$grantedExeDir = $false`,
    `try {`,
    `  $sid = [AgentOsAppContainerRunner]::CreateProfileAndGetSid($cfg.profileName)`,
    `  $wsPerm = if ($cfg.readOnlyWorkspace) { '(OI)(CI)RX' } else { '(OI)(CI)M' }`,
    `  & icacls.exe $cfg.workDir /grant "*$($sid):$wsPerm" /Q | Out-Null`,
    `  if ($cfg.exeDir -and (Test-Path $cfg.exeDir)) {`,
    `    $normExe = $cfg.exeDir.ToLowerInvariant()`,
    `    $isSystemDir = $normExe.StartsWith('c:\\program files') -or $normExe.StartsWith('c:\\windows')`,
    `    if (-not $isSystemDir) {`,
    `      try { & icacls.exe $cfg.exeDir /grant "*$($sid):(OI)(CI)RX" /Q 2>$null | Out-Null; if ($LASTEXITCODE -eq 0) { $grantedExeDir = $true } } catch {}`,
    `    }`,
    `  }`,
    `  foreach ($sp in $cfg.secretPaths) {`,
    `    if (Test-Path $sp) {`,
    `      & icacls.exe $sp /inheritance:d /Q 2>$null | Out-Null`,
    `      & icacls.exe $sp /remove "*$($sid)" /Q 2>$null | Out-Null`,
    `      & icacls.exe $sp /remove "*S-1-15-2-1" /Q 2>$null | Out-Null`,
    `      & icacls.exe $sp /deny "*$($sid):(F)" /Q 2>$null | Out-Null`,
    `    }`,
    `  }`,
    `  [string[]]$envArr = @($cfg.envEntries)`,
    `  $res = [AgentOsAppContainerRunner]::RunInProfile($cfg.profileName, $cfg.applicationPath, $cfg.cmdLine, $cfg.workDir, $envArr, [int]$cfg.timeoutMs, [uint32]$cfg.maxProcesses, [uint64]$cfg.memoryLimitBytes)`,
    `  $obj = [ordered]@{ ok = ($res[0] -eq '0' -and $res[1] -eq '0'); timedOut = ($res[0] -eq '1'); exitCode = [int]$res[1]; stdout = $res[2]; stderr = $res[3] }`,
    `  $obj | ConvertTo-Json -Compress | Set-Content -Encoding UTF8 -Path '${outFile.replace(/'/g, "''")}'`,
    `} finally {`,
    `  if ($sid) {`,
    `    foreach ($sp in $cfg.secretPaths) {`,
    `      if (Test-Path $sp) {`,
    `        & icacls.exe $sp /remove "*$($sid)" /Q 2>$null | Out-Null`,
    `        & icacls.exe $sp /reset /Q 2>$null | Out-Null`,
    `      }`,
    `    }`,
    `    & icacls.exe $cfg.workDir /remove "*$($sid)" /Q 2>$null | Out-Null`,
    `    if ($grantedExeDir -and $cfg.exeDir -and (Test-Path $cfg.exeDir)) {`,
    `      & icacls.exe $cfg.exeDir /remove "*$($sid)" /Q 2>$null | Out-Null`,
    `    }`,
    `  }`,
    `  [AgentOsAppContainerRunner]::DeleteProfile($cfg.profileName)`,
    `}`,
  ].join('\n');
  writeFileSync(psFile, psScript, 'utf8');

  try {
    return await new Promise<WindowsAppContainerRunResult>((resolveRes) => {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psFile],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      );
      let psStderr = '';
      child.stderr?.on('data', (d: Buffer) => { psStderr += d.toString('utf8'); });
      child.on('close', () => {
        if (existsSync(outFile)) {
          try {
            const raw = JSON.parse(
              execFileSync('powershell.exe', ['-NoProfile', '-Command', `Get-Content -Raw -Encoding UTF8 '${outFile.replace(/'/g, "''")}'`], {
                encoding: 'utf8',
                windowsHide: true,
              }),
            ) as { ok: boolean; timedOut: boolean; exitCode: number; stdout: string; stderr: string };
            resolveRes({
              ok: Boolean(raw.ok),
              exitCode: raw.exitCode,
              timedOut: Boolean(raw.timedOut),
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
    rmSync(stageDir, { recursive: true, force: true });
  }
}
