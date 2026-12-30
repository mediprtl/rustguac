#!/usr/bin/env node
/*
 * Pins the keys the client sends for Ctrl+V and Cmd+V.
 *
 * The page takes "v" before Guacamole.Keyboard sees it, gets the text from the
 * browser's paste event or from the clipboard, and then sends the key itself. A
 * desktop must get "v" with Ctrl held, also for Cmd on macOS and when the keys
 * are up before the text was there.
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
const start = html.indexOf('// ── Ctrl+V / Cmd+V clipboard sync ──');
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
    let clipboardRead, now = 0;
    const timers = [];
    const mac = platform === 'MacIntel';
    const noTimers = { setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {} };
    const sandbox = {
        ...noTimers, setTimeout: (fn, ms) => timers.push({ fn, at: now + ms }), window: noTimers, document, displayEl, terminalSession, panelOpen: false, remoteClipboard: '',
        navigator: { platform, clipboard: { readText: () => new Promise((done) => { clipboardRead = () => done('text'); }) } },
        sendClipboardToRemote: () => sent.push('clipboard'),
        client: { sendKeyEvent: (down, k) => sent.push((down ? '+' : '-') + (NAMES[k] || String.fromCharCode(k))) },
    };
    vm.createContext(sandbox);
    vm.runInContext(namespace + keyboardSource + 'var keyboard = new Guacamole.Keyboard(displayEl);'
        + html.slice(start, end), sandbox);
    let time = 0;
    const held = new Set();
    let nativePaste = false;
    const dispatch = (type, e, isStopped = () => false) => {
        for (const { listeners } of [document, displayEl]) {
            if (isStopped()) return;
            for (const [t, fn] of listeners) if (t === type) fn(e);
        }
    };
    const fire = (type, key) => {
        const repeat = type === 'keydown' && held.has(key);
        if (type === 'keydown') held.add(key); else held.delete(key);
        // Chrome on macOS sends no keyup for a key released while Cmd is down.
        if (type === 'keyup' && key !== 'Meta' && held.has('Meta') && mac) return;
        let stopped = false, prevented = false;
        const [code, keyCode] = KEYS[key];
        const e = {
            type, key, code, keyCode, which: keyCode, timeStamp: ++time, location: key.length > 1 ? 1 : 0,
            ctrlKey: held.has('Control'), metaKey: held.has('Meta'), altKey: false, shiftKey: held.has('Shift'), repeat,
            preventDefault() { prevented = true; }, stopPropagation() { stopped = true; }, getModifierState: () => false,
        };
        dispatch(type, e, () => stopped);
        // The browser pastes on Cmd+V on a Mac and on Ctrl+V elsewhere.
        if (type === 'keydown' && key === 'v' && !prevented && (mac ? e.metaKey : e.ctrlKey)) nativePaste = true;
    };
    const tick = async (ms) => {
        now += ms;
        for (const timer of timers.splice(0)) if (timer.at <= now) timer.fn(); else timers.push(timer);
        await new Promise((done) => setImmediate(done));
    };
    return {
        down: (key) => fire('keydown', key),
        up: (key) => fire('keyup', key),
        tick,
        read: async () => {
            assert.ok(clipboardRead, 'the page must read the clipboard itself');
            clipboardRead();
            await tick(0);
            await tick(100);
        },
        paste: async () => {
            assert.ok(nativePaste, 'the browser must be left to paste');
            dispatch('paste', { preventDefault() {}, clipboardData: { getData: () => 'text' } });
            assert.equal(clipboardRead, undefined, 'the page must not ask for the clipboard');
            await tick(0);
            await tick(100);
        },
        keys: () => sent.splice(0).join(' '),
    };
}

for (const [platform, modifier, text, expected] of [
    ['Win32', 'Control', 'paste', '+Ctrl clipboard +v -v -Ctrl'],
    ['MacIntel', 'Control', 'read', '+Ctrl clipboard +v -v -Ctrl'],
    ['MacIntel', 'Meta', 'paste', 'clipboard +Ctrl +v -v -Ctrl'],
]) {
    const p = page(platform);
    p.down(modifier); p.down('v'); await p[text](); p.up('v'); p.up(modifier);
    assert.equal(p.keys(), expected, `${modifier}+v on ${platform}`);
    p.down('v'); p.down('c'); p.up('v'); p.up('c'); await p.tick(1000);
    assert.equal(p.keys(), '+v +c -v -c', `v is typed and released after ${modifier}+v on ${platform}`);
}

// An SSH session.
for (const [platform, modifiers, expected] of [
    ['Win32', ['Control'], '+Ctrl clipboard +v -v -Ctrl'],
    ['Win32', ['Control', 'Shift'], '+Ctrl +Shift clipboard +Win +v -v -Win -Shift -Ctrl'],
    ['MacIntel', ['Meta'], 'clipboard +Win +v -v -Win'],
]) {
    const p = page(platform, true);
    modifiers.forEach(p.down); p.down('v'); await p.paste(); p.up('v'); modifiers.reverse().forEach(p.up);
    assert.equal(p.keys(), expected, `${modifiers.join('+')}+v in a terminal on ${platform}`);
}

// The keys are up before the text is there, and the "v" waits for the clipboard.
{
    const p = page('Win32');
    p.down('Control'); p.down('v'); p.up('v'); p.up('Control');
    const pasted = p.paste();
    assert.equal(p.keys(), '+Ctrl -Ctrl clipboard');
    await pasted;
    assert.equal(p.keys(), '+Ctrl +v -v -Ctrl');
}

// Held down: every repeat is a paste, as in a local app, and never a plain "v".
for (const [platform, modifier] of [['MacIntel', 'Meta'], ['Win32', 'Control']]) {
    const p = page(platform);
    p.down(modifier); p.down('v'); await p.paste(); p.keys();
    p.down('v'); await p.paste(); p.down('v'); await p.paste();
    assert.equal(p.keys().replaceAll('+Ctrl +v -v -Ctrl', '+v -v'), '+v -v +v -v', `${modifier}+v held on ${platform}`);
    p.up('v'); p.up(modifier); p.keys();
    p.down('v'); p.down('c'); p.up('v'); p.up('c');
    assert.equal(p.keys(), '+v +c -v -c');
}

// The browser sends no paste event: the page reads the clipboard after all.
{
    const p = page('MacIntel');
    p.down('Meta'); p.down('v'); p.up('Meta'); await p.tick(200); await p.read();
    assert.equal(p.keys(), 'clipboard +Ctrl +v -v -Ctrl');
}

// Cmd stays down through other keys: it is not held on the remote for the paste.
{
    const p = page('MacIntel');
    p.down('Meta'); p.down('c'); p.up('c'); p.down('v'); await p.paste(); p.up('v');
    assert.equal(p.keys(), '+Win +c -c -Win clipboard +Ctrl +v -v -Ctrl');
    p.down('c'); p.up('c'); p.up('Meta');
    assert.equal(p.keys(), '+Win +c -c -Win', 'a key after the paste still has Cmd');
}

console.log('keyboard-paste: ok');
