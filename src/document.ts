import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';

export interface PlayerDocument extends vscode.CustomDocument {
  /** The same bytes must reach the webview and both converters. */
  readonly source: vscode.Uri;
}

export async function openVideo(uri: vscode.Uri, token: vscode.CancellationToken): Promise<PlayerDocument> {
  if (uri.scheme !== 'git') {
    return { uri, source: uri, dispose: () => undefined };
  }

  // A git: URI points at a revision or the index. Its fsPath names the working
  // tree file, which can contain different bytes or no longer exist at all.
  if (token.isCancellationRequested) {
    throw new vscode.CancellationError();
  }
  const directory = await mkdtemp(path.join(tmpdir(), 'eisha-'));
  const cleanup = () => rm(directory, { recursive: true, force: true, maxRetries: 3 });
  try {
    const extension = path.extname(uri.fsPath);
    const source = vscode.Uri.file(path.join(directory, 'video' + extension));
    await vscode.workspace.fs.copy(uri, source);
    if (token.isCancellationRequested) {
      throw new vscode.CancellationError();
    }
    const snapshot = new vscode.Disposable(() => {
      void cleanup().catch((error: unknown) => console.warn('Eisha could not remove a video snapshot', error));
    });
    return {
      uri,
      source,
      dispose: () => {
        snapshot.dispose();
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
