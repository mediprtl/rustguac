#!/usr/bin/env node
/*
 * Pins the keys the client sends for Ctrl+V and Cmd+V.
 *
 * The page takes "v" before Guacamole.Keyboard sees it, reads the clipboard,
 * and then sends the key itself. A desktop must get "v" with Ctrl held, also
 * for Cmd on macOS and when the keys are up before the clipboard was read.
 * An SSH session must get Cmd+V for Cmd+V and Ctrl+Shift+V: guacd's terminal
 * pastes on Cmd+V, while Ctrl+V is a control character there.
 * Usage: node tests/keyboard-paste.mjs
 */

import { readFile } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFile(join(root, f), 'utf8');
const [namespace, keyboardSource, html] = await Promise.all(
    ['static/guac/Namespace.js', 'static/guac/Keyboard.js', 'static/client.html'].map(read));
const start = html.indexOf('var _pasteIntercepted = false;');
const end = html.indexOf('// Release all held keys when the window loses focus', start);
assert.ok(start !== -1 && end > start, 'client.html paste handling must exist');

const NAMES = { 0xFFE1: 'Shift', 0xFFE3: 'Ctrl', 0xFFE7: 'Win' };
const KEYS = { Control: ['ControlLeft', 17], Shift: ['ShiftLeft', 16], Meta: ['MetaLeft', 91], v: ['KeyV', 86], c: ['KeyC', 67] };

function page(platform, terminalSession = false) {
    const target = () => {
        const listeners = [];
        return { listeners, addEventListener: (type, fn) => listeners.push([type, fn]) };
    };
    const document = target(), displayEl = target(), sent = [];
    let clipboardRead;
    const noTimers = { setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {} };
    const sandbox = {
        ...noTimers, window: noTimers, document, displayEl, terminalSession, panelOpen: false, remoteClipboard: '',
        navigator: { platform, clipboard: { readText: () => new Promise((done) => { clipboardRead = () => done('text'); }) } },
        sendClipboardToRemote: () => sent.push('clipboard'),
        client: { sendKeyEvent: (down, k) => sent.push((down ? '+' : '-') + (NAMES[k] || String.fromCharCode(k))) },
    };
    vm.createContext(sandbox);
    vm.runInContext(namespace + keyboardSource + 'var keyboard = new Guacamole.Keyboard(displayEl);'
        + html.slice(start, end), sandbox);
    let time = 0;
    const held = new Set();
    const fire = (type, key) => {
        if (type === 'keydown') held.add(key); else held.delete(key);
        // Chrome on macOS sends no keyup for a key released while Cmd is down.
        if (type === 'keyup' && key !== 'Meta' && held.has('Meta') && platform === 'MacIntel') return;
        let stopped = false;
        const [code, keyCode] = KEYS[key];
        const e = {
            type, key, code, keyCode, which: keyCode, timeStamp: ++time, location: key.length > 1 ? 1 : 0,
            ctrlKey: held.has('Control'), metaKey: held.has('Meta'), altKey: false, shiftKey: held.has('Shift'), repeat: false,
            preventDefault() {}, stopPropagation() { stopped = true; }, getModifierState: () => false,
        };
        for (const { listeners } of [document, displayEl]) {
            if (stopped) return;
            for (const [t, fn] of listeners) if (t === type) fn(e);
        }
    };
    return {
        down: (key) => fire('keydown', key),
        up: (key) => fire('keyup', key),
        read: async () => { clipboardRead(); await new Promise((done) => setImmediate(done)); },
        keys: () => sent.splice(0).join(' '),
    };
}

for (const [platform, modifier, expected] of [
    ['Win32', 'Control', '+Ctrl clipboard +v -v -Ctrl'],
    ['MacIntel', 'Control', '+Ctrl clipboard +v -v -Ctrl'],
    ['MacIntel', 'Meta', 'clipboard +Ctrl +v -v -Ctrl'],
]) {
    const p = page(platform);
    p.down(modifier); p.down('v'); await p.read(); p.up('v'); p.up(modifier);
    assert.equal(p.keys(), expected, `${modifier}+v on ${platform}`);
    p.down('v'); p.down('c'); p.up('v'); p.up('c');
    assert.equal(p.keys(), '+v +c -v -c', `v is typed and released after ${modifier}+v on ${platform}`);
}

// An SSH session.
for (const [platform, modifier, expected] of [
    ['Win32', 'Control', '+Ctrl clipboard +v -v -Ctrl'],
    ['MacIntel', 'Meta', 'clipboard +Win +v -v -Win'],
]) {
    const p = page(platform, true);
    p.down(modifier); p.down('v'); await p.read(); p.up('v'); p.up(modifier);
    assert.equal(p.keys(), expected, `${modifier}+v in a terminal on ${platform}`);
}

{
    const p = page('Win32', true);
    p.down('Control'); p.down('Shift'); p.down('v'); await p.read(); p.up('v'); p.up('Shift'); p.up('Control');
    assert.equal(p.keys(), '+Ctrl +Shift clipboard +Win +v -v -Win -Shift -Ctrl', 'Ctrl+Shift+v in a terminal');
}

// The keys are up before the clipboard was read.
{
    const p = page('Win32');
    p.down('Control'); p.down('v'); p.up('v'); p.up('Control'); await p.read();
    assert.equal(p.keys(), '+Ctrl -Ctrl clipboard +Ctrl +v -v -Ctrl');
}

// Cmd stays down through other keys: it is not held on the remote for the paste.
{
    const p = page('MacIntel');
    p.down('Meta'); p.down('c'); p.up('c'); p.down('v'); await p.read(); p.up('v');
    assert.equal(p.keys(), '+Win +c -c -Win clipboard +Ctrl +v -v -Ctrl');
    p.down('c'); p.up('c'); p.up('Meta');
    assert.equal(p.keys(), '+Win +c -c -Win', 'a key after the paste still has Cmd');
}

console.log('keyboard-paste: ok');
