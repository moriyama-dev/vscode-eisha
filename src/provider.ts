import * as vscode from 'vscode';
import type { PlayerCommand, PlayerInspection, WindowPlace } from './core/protocol';
import { restoredVideos, stillRestored } from './core/restored';
import { openVideo, type PlayerDocument } from './document';
import type { Services } from './services';
import { PlayerSession } from './session';

export const VIEW_TYPE = 'eisha.player';
const FOCUS_CONTEXT = 'eisha.playerFocused';
/** How long a player that is being opened is given to become the active editor by itself. */
const OPENING_MS = 600;
/** How long a player may take to become the active editor after it was asked to. */
const FRONT_MS = 2000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The URIs of the videos that have a player tab, in any window. */
function openVideos(): string[] {
  const uris = vscode.window.tabGroups.all
    .flatMap((group) => group.tabs)
    .map((tab) => tab.input)
    .filter((input): input is vscode.TabInputCustom => input instanceof vscode.TabInputCustom)
    .filter((input) => input.viewType === VIEW_TYPE)
    .map((input) => input.uri.toString());
  return [...new Set(uris)];
}

/** Opens videos in the player and keeps track of which player the key bindings apply to. */
export class PlayerProvider implements vscode.CustomReadonlyEditorProvider<PlayerDocument> {
  private readonly sessions = new Set<PlayerSession>();
  private lastActive: PlayerSession | undefined;
  /** Videos the editor reopened when it started. They stay where they were. */
  private restored: Set<string>;
  private readonly tabListener: vscode.Disposable;

  constructor(private readonly services: Services) {
    const open = openVideos();
    this.restored = restoredVideos(services.openVideos(), open);
    void services.noteOpenVideos(open);
    this.tabListener = vscode.window.tabGroups.onDidChangeTabs(() => {
      const now = openVideos();
      this.restored = stillRestored(this.restored, now);
      void services.noteOpenVideos(now);
    });
  }

  openCustomDocument(
    uri: vscode.Uri,
    _context: vscode.CustomDocumentOpenContext,
    token: vscode.CancellationToken,
  ): Promise<PlayerDocument> {
    return openVideo(uri, token);
  }

  resolveCustomEditor(document: PlayerDocument, panel: vscode.WebviewPanel): void {
    // A comparison has one tab for two panels. Only a player with its own
    // custom editor tab can be moved by reopening its URI in another group.
    const group = vscode.window.tabGroups.all.find((g) => g.viewColumn === panel.viewColumn);
    const input = group?.activeTab?.input;
    const standalone =
      input instanceof vscode.TabInputCustom &&
      input.viewType === VIEW_TYPE &&
      input.uri.toString() === document.uri.toString();
    const session = new PlayerSession(this.services, document, panel, standalone, {
      focusChanged: () => this.updateFocus(),
      move: (which, to) => void this.move(which, to),
    });
    this.sessions.add(session);
    this.lastActive = session;
    panel.onDidChangeViewState(() => {
      if (panel.active) {
        this.lastActive = session;
      }
    });
    panel.onDidDispose(() => {
      session.dispose();
      this.sessions.delete(session);
      if (this.lastActive === session) {
        this.lastActive = undefined;
      }
      this.updateFocus();
    });
    if (this.services.openIn() === 'newWindow' && !this.restored.has(document.uri.toString())) {
      void this.moveToWindow(session, true);
    }
  }

  /** Moves the player that has the keyboard, or else the one used last. */
  move(session = this.target(), to: WindowPlace): Promise<void> {
    return to === 'newWindow' ? this.moveToWindow(session, false) : this.moveToMainWindow(session);
  }

  /** Sends a command to the player that has the keyboard, or else the one used last. */
  command(name: PlayerCommand, arg?: number): void {
    this.target()?.command(name, arg);
  }

  /**
   * Moves a player into a window of its own. With `join`, it goes into the
   * window of a player moved earlier when there is one, so that videos opened
   * one after another share the window the user has already put in place.
   */
  private async moveToWindow(session: PlayerSession | undefined, join: boolean): Promise<void> {
    if (!session?.standalone) {
      return;
    }
    const column = session.panel.viewColumn;
    const floating = join ? [...this.sessions].filter((other) => other !== session && other.floating) : [];
    if (floating.some((other) => other.panel.viewColumn === column)) {
      // Opened from inside a player's window: it is where it belongs.
      session.floating = true;
      return;
    }
    const target = floating.find((other) => other.panel.viewColumn !== undefined)?.panel.viewColumn;
    if (target !== undefined) {
      this.services.log.info('moving a player into the window of another');
      session.origin = column;
      session.floating = true;
      await this.place(session, target);
      return;
    }
    // The editor's command for this acts on the active editor, so the player has to be it.
    if (!(await this.bringToFront(session, join ? OPENING_MS : 0))) {
      this.services.log.warn('a player did not become the active editor, so it was not moved');
      return;
    }
    this.services.log.info('moving a player into a new window');
    session.origin = session.panel.viewColumn;
    session.floating = true;
    session.expectReload();
    await vscode.commands.executeCommand('workbench.action.moveEditorToNewWindow');
  }

  /**
   * Moves a player back among the other editors: into the group it came from
   * when that is still there, else into the first group.
   */
  private async moveToMainWindow(session: PlayerSession | undefined): Promise<void> {
    if (!session?.standalone) {
      return;
    }
    const column = session.panel.viewColumn;
    const origin = session.origin;
    this.services.log.info('moving a player back to the main window');
    session.floating = false;
    // The groups of the main window are numbered before those of the other windows.
    await this.place(
      session,
      origin !== undefined && column !== undefined && origin < column ? origin : vscode.ViewColumn.One,
    );
  }

  /**
   * Puts a player into another editor group. A video has one player only, so
   * opening it in a group moves the player it already has, in whichever
   * window that is.
   */
  private async place(session: PlayerSession, column: vscode.ViewColumn): Promise<void> {
    const tab = vscode.window.tabGroups.all
      .flatMap((group) => group.tabs)
      .find(
        (candidate) =>
          candidate.input instanceof vscode.TabInputCustom &&
          candidate.input.viewType === VIEW_TYPE &&
          candidate.input.uri.toString() === session.uri.toString(),
      );
    session.expectReload();
    await vscode.commands.executeCommand('vscode.openWith', session.uri, VIEW_TYPE, {
      viewColumn: column,
      preview: tab?.isPreview ?? false,
    });
  }

  /** A diff contains two players. Tests can address each side by its original URI. */
  inspect(uri?: vscode.Uri): Promise<PlayerInspection> | undefined {
    const session = uri ? [...this.sessions].find((s) => s.uri.toString() === uri.toString()) : this.lastActive;
    return session?.inspect();
  }

  pushSettings(): void {
    for (const session of this.sessions) {
      session.pushSettings();
    }
  }

  reloadAll(): void {
    for (const session of this.sessions) {
      session.reload();
    }
  }

  dispose(): void {
    this.tabListener.dispose();
    for (const session of this.sessions) {
      session.dispose();
      // The window can close with a Git comparison still open.
      session.document.dispose();
    }
    this.sessions.clear();
  }

  private target(): PlayerSession | undefined {
    return [...this.sessions].find((s) => s.focused) ?? this.lastActive;
  }

  /**
   * Makes a player the active editor. One that is still being opened gets
   * `patience` milliseconds to become it by itself. Returns false when it did
   * not get there.
   */
  private async bringToFront(session: PlayerSession, patience: number): Promise<boolean> {
    // Which tab group is active is not asked: the editor does not always keep that up to date across windows.
    const inFront = (): boolean => this.sessions.has(session) && session.panel.active;
    const opened = Date.now() + patience;
    while (!inFront() && Date.now() < opened) {
      await sleep(50);
    }
    if (!inFront()) {
      try {
        session.panel.reveal();
      } catch {
        // The player was closed in the meantime.
        return false;
      }
    }
    const deadline = Date.now() + FRONT_MS;
    while (!inFront() && Date.now() < deadline) {
      await sleep(50);
    }
    return inFront();
  }

  // The single-letter key bindings must only apply while a player has the keyboard.
  private updateFocus(): void {
    const focused = [...this.sessions].some((s) => s.focused);
    void vscode.commands.executeCommand('setContext', FOCUS_CONTEXT, focused);
  }
}
