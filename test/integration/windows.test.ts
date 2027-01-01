import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { FIXTURES, VIEW_TYPE, canClick, editorWindows, fixtureUri, loaded, open, waitFor } from './support';

const [MP4, MKV] = FIXTURES;

/** The tab group each open player is in, by file name. */
function playerGroups(): Map<string, vscode.TabGroup> {
  const groups = new Map<string, vscode.TabGroup>();
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      if (tab.input instanceof vscode.TabInputCustom && tab.input.viewType === VIEW_TYPE) {
        groups.set(tab.label, group);
      }
    }
  }
  return groups;
}

async function setOpenIn(value: 'newWindow' | undefined): Promise<void> {
  await vscode.workspace.getConfiguration('eisha').update('openIn', value, vscode.ConfigurationTarget.Global);
}

describe('Windows', function () {
  this.timeout(60000);

  before(async () => {
    for (const command of ['closeSidebar', 'closeAuxiliaryBar', 'closePanel']) {
      await vscode.commands.executeCommand(`workbench.action.${command}`);
    }
  });

  afterEach(async () => {
    await setOpenIn(undefined);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  it('keeps the position when a player moves to a window of its own and back', async () => {
    await open(MP4);
    await vscode.commands.executeCommand('eisha.jumpToPercent', 50);
    await waitFor('the picture at the middle of the video', (state) => Math.abs(state.time - 4) < 0.2);
    assert.equal(vscode.window.tabGroups.all.length, 1);

    await vscode.commands.executeCommand('eisha.moveToNewWindow');
    const moved = await waitFor(
      'the player to load again in its own window',
      (state) => state.floating && state.videoReadyState >= 2 && Math.abs(state.time - 4) < 0.2,
    );
    assert.ok(moved.paused, 'a player that was paused stays paused');
    assert.equal(vscode.window.tabGroups.all.length, 2, 'the window has an editor group of its own');
    assert.equal(playerGroups().get(MP4.file)?.tabs.length, 1, 'the player is alone in it');

    await vscode.commands.executeCommand('eisha.moveToMainWindow');
    await waitFor(
      'the player to load again in the main window',
      (state) => !state.floating && state.videoReadyState >= 2 && Math.abs(state.time - 4) < 0.2,
    );
    assert.equal(vscode.window.tabGroups.all.length, 1, 'the other window is gone');
  });

  it('keeps both sides of a comparison together when videos open in a new window', async () => {
    await setOpenIn('newWindow');
    await vscode.commands.executeCommand('vscode.diff', fixtureUri(MP4), fixtureUri(MKV));
    for (const fixture of [MP4, MKV]) {
      const state = await waitFor(fixture.file, loaded(fixture), fixtureUri(fixture));
      assert.equal(state.phase, 'init');
      assert.ok(!state.floating);
    }
    assert.equal(vscode.window.tabGroups.all.length, 1);
  });

  it('opens a video in a window of its own when set to, and the next one beside it', async () => {
    await setOpenIn('newWindow');
    await open(MP4);
    await waitFor('the player to be given a window', (state) => state.floating && state.videoReadyState >= 2);
    assert.equal(vscode.window.tabGroups.all.length, 2);
    const first = playerGroups().get(MP4.file);
    assert.equal(first?.tabs.length, 1);

    await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.joinPath(fixtures(), MKV.file), VIEW_TYPE, {
      viewColumn: vscode.ViewColumn.One,
    });
    await waitFor(
      'the second player to join the first',
      (state) => state.floating && state.videoMode === MKV.video && state.videoReadyState >= 2,
    );
    const groups = playerGroups();
    assert.equal(groups.get(MKV.file), groups.get(MP4.file), 'both players share a window');
    assert.equal(vscode.window.tabGroups.all.length, 2, 'no third window was opened');
    if (canClick()) {
      assert.equal(editorWindows().length, 2);
    }
  });
});

function fixtures(): vscode.Uri {
  const extension = vscode.extensions.getExtension('moriyama-dev.vscode-eisha');
  assert.ok(extension);
  return vscode.Uri.joinPath(extension.extensionUri, 'test', 'fixtures');
}
