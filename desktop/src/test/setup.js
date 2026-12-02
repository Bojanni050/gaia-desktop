/**
 * Test setup: give the components a `localStorage`.
 *
 * Node 22+ defines its own `localStorage` getter on `globalThis` — backed by `--localstorage-file`,
 * `undefined` without it. Vitest builds its jsdom environment on top of that global and does not
 * replace bindings that already exist, so under those Node versions `globalThis`, `window` and
 * `document.defaultView` all hand back Node's `undefined`. Every component that reads `gaia.lang`
 * (lexicon, greeting, phrases) then threw "Cannot read properties of undefined (reading 'getItem')"
 * — 58 tests failed on Node 26 that pass on Node 18.
 *
 * The app itself is unaffected (WebView2 has a real one); this only restores the test DOM's. A plain
 * in-memory Storage is enough: the tests read and write strings and nothing outlives the file.
 */
class MemoryStorage {
  #items = new Map();

  get length() {
    return this.#items.size;
  }

  key(index) {
    return [...this.#items.keys()][index] ?? null;
  }

  getItem(key) {
    const value = this.#items.get(String(key));
    return value === undefined ? null : value;
  }

  setItem(key, value) {
    this.#items.set(String(key), String(value));
  }

  removeItem(key) {
    this.#items.delete(String(key));
  }

  clear() {
    this.#items.clear();
  }
}

for (const name of ['localStorage', 'sessionStorage']) {
  if (typeof globalThis[name] === 'undefined') {
    Object.defineProperty(globalThis, name, {
      value: new MemoryStorage(),
      configurable: true,
      writable: true,
    });
  }
}
