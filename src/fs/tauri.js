// Native backend for the Tauri desktop build.
import { open, save, confirm as confirmDialog } from '@tauri-apps/plugin-dialog';
import { readFile, writeFile, stat } from '@tauri-apps/plugin-fs';
import { decodeBytes, encodeText } from './encoding.js';
import { openUrl } from '@tauri-apps/plugin-opener';
import { invoke, convertFileSrc } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Menu, Submenu, MenuItem, PredefinedMenuItem } from '@tauri-apps/api/menu';

const MD_FILTER = [{ name: 'Markdown', extensions: ['md', 'markdown', 'mdx', 'txt'] }];

export const capabilities = { folders: true };

// Documents the user opens are added to the fs scope at runtime (Rust accepts document files
// only); the capability file grants no blanket access to the disk.
async function allowPath(path) {
  try { await invoke('allow_path', { path }); } catch (e) { console.warn('allow_path', e); }
}

export function confirm(message, okLabel, cancelLabel) {
  return confirmDialog(message, { title: 'MDnote', kind: 'warning', okLabel, cancelLabel });
}

const baseName = (path) => path.split(/[\\/]/).pop();
const dirName = (path) => path.slice(0, -baseName(path).length - 1);

async function fileMtime(path) {
  try { const s = await stat(path); return s.mtime ? new Date(s.mtime).getTime() : null; } catch { return null; }
}

async function docFromPath(path) {
  await allowPath(path);
  // Time first, content second: if another program is still writing the file, the next check
  // sees a newer time and reads it again.
  const mtime = await fileMtime(path);
  const { text, encoding, bom } = decodeBytes(await readFile(path));
  return { name: baseName(path), text, ref: { kind: 'path', path }, key: 'p:' + path, encoding, bom, mtime, dir: dirName(path) };
}

// Served by the docimg protocol in lib.rs: images in the folder of an opened document.
export function assetUrl(absPath) { return convertFileSrc(absPath, 'docimg'); }

// Join a document folder and a relative path without touching the disk (sync, for rendering).
export function resolvePath(dir, rel) {
  const sep = dir.includes('\\') ? '\\' : '/';
  if (/^([a-zA-Z]:[\\/]|[\\/])/.test(rel)) return rel;
  const parts = dir.split(/[\\/]/);
  for (const p of rel.split(/[\\/]/)) {
    if (!p || p === '.') continue;
    if (p === '..') { if (parts.length > 1) parts.pop(); continue; }
    parts.push(p);
  }
  return parts.join(sep);
}

export async function mtime(ref) {
  return ref?.kind === 'path' ? fileMtime(ref.path) : null;
}

export async function reread(ref) {
  return ref?.kind === 'path' ? docFromPath(ref.path) : null;
}

export async function openFile() {
  const path = await open({ filters: MD_FILTER, multiple: false, directory: false });
  if (!path) return null;
  return docFromPath(path);
}

export async function openPath(path) {
  return docFromPath(path);
}

export async function saveFile(ref, name, text, opts = {}) {
  if (ref?.kind === 'path') {
    await writeFile(ref.path, encodeText(text, opts.bom));
    return { ref, name, mtime: await fileMtime(ref.path) };
  }
  return saveFileAs(name, text, opts);
}

export async function saveFileAs(name, text, opts = {}) {
  const path = await save({ defaultPath: name, filters: MD_FILTER });
  if (!path) return null;
  await allowPath(path);
  await writeFile(path, encodeText(text, opts.bom));
  return { ref: { kind: 'path', path }, name: baseName(path), key: 'p:' + path, mtime: await fileMtime(path), dir: dirName(path) };
}

// Used for exports (HTML). Asks where to save instead of "downloading".
export async function download(name, text) {
  const ext = name.split('.').pop();
  const path = await save({ defaultPath: name, filters: [{ name: ext.toUpperCase(), extensions: [ext] }] });
  if (!path) return false;
  await writeFile(path, encodeText(text));
  return true;
}

export async function openFolder() {
  const dir = await open({ directory: true, multiple: false });
  if (!dir) return null;
  return openFolderPath(dir);
}

// Also used to restore the last folder on launch. Rust walks the folder in one call.
export async function openFolderPath(dir) {
  const files = await invoke('list_folder', { root: dir });
  const sep = dir.includes('\\') ? '\\' : '/';
  const root = dir.endsWith(sep) ? dir.slice(0, -1) : dir;
  const name = baseName(root) || root;
  return { name, tree: toTree(files.map((f) => f.split(sep)), root, name, sep), root: dir };
}

// Relative paths (as lists of names) -> nested nodes, folders first, natural order.
function toTree(files, dir, path, sep) {
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  const folders = new Map();
  const here = [];
  for (const [first, ...rest] of files) {
    if (rest.length) folders.set(first, [...(folders.get(first) || []), rest]);
    else here.push({ type: 'file', name: first, path: path + '/' + first, ref: { kind: 'path', path: dir + sep + first } });
  }
  const dirs = [...folders].map(([name, sub]) => ({
    type: 'dir', name, path: path + '/' + name, children: toTree(sub, dir + sep + name, path + '/' + name, sep),
  }));
  return [...dirs.sort(byName), ...here.sort(byName)];
}

export async function readEntry(entry) {
  return docFromPath(entry.ref.path);
}

export async function openRecent(item) {
  return docFromPath(item.path);
}

export async function canReopenSilently(item) {
  return !!item.path;
}

export async function openExternal(url) {
  await openUrl(url);
}

// Desktop-only hooks: file passed on launch, and files sent by a second launch.
export async function launchFile() {
  try { return await invoke('launch_file'); } catch { return null; }
}

export function onOpenFile(handler) {
  return listen('open-file', (e) => handler(e.payload));
}

// The native title bar shows the document (and its unsaved dot), like document.title in a browser.
let shownTitle = null;
export function setWindowTitle(title) {
  if (title === shownTitle) return; // called on every keystroke
  shownTitle = title;
  getCurrentWindow().setTitle(title).catch(() => { /* window not ready */ });
}

export { isMac } from '../i18n.js';

// macOS menu bar with the app's commands. `cmd(name)` runs a command; `t` gives the labels.
// Edit and Window use the system's own items, as the default Tauri menu did.
export async function installMacMenu(cmd, t) {
  const item = (text, accelerator, name) => MenuItem.new({ text, accelerator, action: () => cmd(name) });
  const sys = (name) => PredefinedMenuItem.new({ item: name });
  const app = await Submenu.new({ text: 'MDnote', items: await Promise.all([
    item(t('menu.settings'), 'CmdOrCtrl+,', 'settings'),
    sys('Separator'), sys('Services'), sys('Separator'),
    sys('Hide'), sys('HideOthers'), sys('ShowAll'), sys('Separator'), sys('Quit'),
  ]) });
  const file = await Submenu.new({ text: t('menu.file'), items: await Promise.all([
    item(t('sidebar.newDoc'), 'CmdOrCtrl+N', 'n'),
    item(t('sidebar.openFile'), 'CmdOrCtrl+O', 'o'),
    item(t('sidebar.openFolder'), null, 'folder'),
    sys('Separator'),
    item(t('sidebar.save'), 'CmdOrCtrl+S', 's'),
    item(t('sidebar.saveAs'), 'CmdOrCtrl+Shift+S', 'S'),
    sys('Separator'),
    item(t('menu.exportHtml'), null, 'html'),
    item(t('menu.exportPdf'), 'CmdOrCtrl+P', 'p'),
    sys('Separator'), sys('CloseWindow'),
  ]) });
  const edit = await Submenu.new({ text: t('menu.edit'), items: await Promise.all([
    sys('Undo'), sys('Redo'), sys('Separator'), sys('Cut'), sys('Copy'), sys('Paste'), sys('SelectAll'),
    sys('Separator'), item(t('menu.find'), 'CmdOrCtrl+F', 'f'),
  ]) });
  const view = await Submenu.new({ text: t('menu.view'), items: await Promise.all([
    item(t('view.read'), 'CmdOrCtrl+1', '1'),
    item(t('view.edit'), 'CmdOrCtrl+2', '2'),
    item(t('view.split'), 'CmdOrCtrl+3', '3'),
    sys('Separator'), sys('Fullscreen'),
  ]) });
  const win = await Submenu.new({ text: t('menu.window'), items: await Promise.all([sys('Minimize'), sys('Maximize')]) });
  const menu = await Menu.new({ items: [app, file, edit, view, win] });
  await menu.setAsAppMenu();
}

// Files dropped on the window arrive through Tauri (with their real paths) rather than as
// HTML5 drop events, so a dropped file can be saved back in place with Ctrl+S.
export function onDrop({ enter, leave, drop }) {
  return getCurrentWebview().onDragDropEvent((e) => {
    const p = e.payload;
    if (p.type === 'enter') enter(p.paths || []);
    else if (p.type === 'leave') leave();
    else if (p.type === 'drop') drop(p.paths || []);
  });
}
