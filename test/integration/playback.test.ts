import * as assert from 'node:assert/strict';
import { copyFile, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  FIXTURES,
  assertInSync,
  canClick,
  fixtureUri,
  loaded,
  open,
  startByClicking,
  useEngine,
  waitFor,
} from './support';

interface GitExtension {
  getAPI(version: 1): {
    init(root: vscode.Uri): Promise<{ add(paths: string[]): Promise<void>; status(): Promise<void> } | null>;
    toGitUri(uri: vscode.Uri, ref: string): vscode.Uri;
  };
}

describe('Playback', function () {
  this.timeout(60000);
  const repositories: string[] = [];

  before(async () => {
    for (const command of ['closeSidebar', 'closeAuxiliaryBar', 'closePanel']) {
      await vscode.commands.executeCommand(`workbench.action.${command}`);
    }
  });

  after(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await vscode.workspace.getConfiguration('eisha').update('ffmpegPath', undefined, vscode.ConfigurationTarget.Global);
    for (const root of repositories) {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  for (const engine of ['bundled', 'ffmpeg'] as const) {
    describe(`with the ${engine === 'bundled' ? 'built-in converter' : 'installed ffmpeg'}`, () => {
      let available = false;

      before(async () => {
        available = await useEngine(engine);
        // The built-in converter is always there; ffmpeg may not be installed.
        assert.ok(available || engine === 'ffmpeg', 'the built-in converter loads');
      });

      afterEach(async () => {
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
      });

      it('opens both sides of a Git diff with sound by default', async function () {
        const git = vscode.extensions.getExtension<GitExtension>('vscode.git');
        if (!available || !git) {
          this.skip();
        }
        const api = (await git.activate()).getAPI(1);
        const root = vscode.Uri.file(await mkdtemp(path.join(tmpdir(), 'eisha-test-')));
        repositories.push(root.fsPath);
        try {
          const repo = await api.init(root);
          assert.ok(repo);
          const fixture = FIXTURES[0];
          const before = vscode.Uri.joinPath(root, 'before.mp4');
          const after = vscode.Uri.joinPath(root, 'after.mp4');
          await copyFile(fixtureUri(fixture).fsPath, before.fsPath);
          await repo.add([before.fsPath]);
          // Only the index has the original. Using its working tree path would fail.
          await rename(before.fsPath, after.fsPath);
          await repo.status();
          const original = api.toGitUri(before, '');
          await vscode.commands.executeCommand('vscode.diff', original, after);

          for (const side of [original, after]) {
            const state = await waitFor(side.scheme, loaded(fixture), side);
            assert.equal(state.phase, 'init', state.message ?? side.scheme);
            assert.equal(state.audioMode, 'stream');
            assert.ok(state.videoWidth > 0);
          }
        } finally {
          await vscode.commands.executeCommand('workbench.action.closeAllEditors');
          await vscode.commands.executeCommand('git.close', root);
        }
      });

      for (const fixture of FIXTURES) {
        it(`loads ${fixture.file} and moves to a new position`, async function () {
          if (!available) {
            this.skip();
          }
          const ready = await open(fixture);
          assert.equal(ready.audioMode, fixture.audio);
          assert.ok(Math.abs(ready.duration - 8) < 0.3, `duration is about 8s, got ${ready.duration}`);
          assert.ok(ready.videoWidth > 0, 'the picture has been decoded');
          assert.ok(ready.paused, 'nothing plays before the user asks');

          await vscode.commands.executeCommand('eisha.jumpToPercent', 50);
          const moved = await waitFor(
            'the picture at the middle of the video',
            (state) => Math.abs(state.time - state.duration / 2) < 0.2 && state.videoReadyState >= 2,
          );
          assert.ok(moved.paused, 'a seek does not start playback');
        });

        it(`plays ${fixture.file} in step with its sound`, async function () {
          if (!available || !canClick()) {
            this.skip();
          }
          await open(fixture);

          await startByClicking();
          const playing = await waitFor(
            'the video to play past the first second',
            (state) => !state.paused && state.soundPaused === false && state.time > 1,
          );
          assertInSync(playing, 'while playing');

          await vscode.commands.executeCommand('eisha.jumpToPercent', 50);
          const resumed = await waitFor(
            'the video to play on from the middle',
            (state) => !state.paused && state.soundPaused === false && state.time > 4.5 && state.time < 7,
          );
          assertInSync(resumed, 'after a seek');
        });
      }
    });
  }
});
