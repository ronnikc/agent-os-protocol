// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import type { LobbyStore } from '../store.js';

export interface GoogleDriveFileSelection {
  fileId: string;
  name: string;
  mimeType: string;
  accessToken: string;
}

export interface DownloadedDriveFile {
  name: string;
  mimeType: string;
  content: Buffer;
}

const MAX_DRIVE_DOWNLOAD_BYTES = 25 * 1024 * 1024; // 25 MiB cap
const DRIVE_FILE_ID_REGEX = /^[A-Za-z0-9_-]{8,128}$/;

/** Download a selected file from Google Drive via Picker OAuth token under drive.file scope. */
export async function downloadGoogleDriveFile(
  selection: GoogleDriveFileSelection,
  _store: LobbyStore
): Promise<DownloadedDriveFile> {
  if (typeof selection.fileId !== 'string' || !DRIVE_FILE_ID_REGEX.test(selection.fileId)) {
    throw new Error('Invalid Google Drive fileId format');
  }
  // Production URL resolves via standard Google Drive files API
  const downloadUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(selection.fileId)}?alt=media`;

  try {
    const res = await fetch(downloadUrl, {
      headers: {
        Authorization: `Bearer ${selection.accessToken}`
      },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });

    if (!res.ok) {
      throw new Error(`Google API returned HTTP ${res.status}`);
    }

    const declaredLen = Number(res.headers.get('content-length') || '0');
    if (Number.isFinite(declaredLen) && declaredLen > MAX_DRIVE_DOWNLOAD_BYTES) {
      throw new Error(`Google Drive file exceeds maximum allowed size (${MAX_DRIVE_DOWNLOAD_BYTES} bytes)`);
    }

    const arrayBuffer = await res.arrayBuffer();
    if (arrayBuffer.byteLength > MAX_DRIVE_DOWNLOAD_BYTES) {
      throw new Error(`Google Drive file exceeds maximum allowed size (${MAX_DRIVE_DOWNLOAD_BYTES} bytes)`);
    }
    const content = Buffer.from(arrayBuffer);

    return {
      name: selection.name,
      mimeType: selection.mimeType,
      content
    };
  } catch (err) {
    throw new Error(`Failed to download file from Google Drive: ${(err as Error).message}`);
  }
}
