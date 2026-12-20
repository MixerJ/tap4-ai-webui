const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { describe, it } = require('node:test');
const ts = require('typescript');

const source = fs.readFileSync('lib/adsense-lifecycle.ts', 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText;

// Each fixture gets a fresh module and DOM mocks. No real script or network is loaded.
function createFixture({ width = 320, consent = null, queue, loading, fallback = false } = {}) {
  const listeners = new Map();
  let intersectionObserver;
  let resizeObserver;
  let currentWidth = width;
  let savedConsent = consent;
  const win = {
    innerHeight: 700,
    adsbygoogle: queue,
    localStorage: { getItem: () => savedConsent },
    addEventListener(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(listener);
    },
    removeEventListener(event, listener) {
      listeners.get(event)?.delete(listener);
    },
  };
  const context = {
    exports: {},
    window: win,
    document: {
      visibilityState: 'visible',
      addEventListener: win.addEventListener,
      removeEventListener: win.removeEventListener,
    },
    process: { env: { NODE_ENV: 'test' } },
    IntersectionObserver: class {
      constructor(callback, options) {
        this.options = options;
        this.callback = callback;
        this.disconnected = false;
        intersectionObserver = this;
      }
      observe() {}
      disconnect() {
        this.disconnected = true;
      }
    },
    ResizeObserver: class {
      constructor(callback) {
        this.callback = callback;
        this.disconnected = false;
        resizeObserver = this;
      }
      observe() {}
      disconnect() {
        this.disconnected = true;
      }
    },
  };
  if (fallback) delete context.IntersectionObserver;
  vm.runInNewContext(compiled, context);
  let top = 0;
  const container = { getBoundingClientRect: () => ({ top, bottom: top + 200 }) };
  const ad = {
    isConnected: true,
    getBoundingClientRect: () => ({ width: currentWidth }),
    hasAttribute: () => false,
  };
  return {
    ad,
    win,
    attach: (node = ad) => context.exports.default(node, container, loading),
    view: (...states) => intersectionObserver.callback(states.map((isIntersecting) => ({ isIntersecting }))),
    margin: () => intersectionObserver.options.rootMargin,
    setVisibility(value) {
      context.document.visibilityState = value;
      listeners.get('visibilitychange')?.forEach((fn) => fn());
    },
    moveTo(value) {
      top = value;
      listeners.get('scroll')?.forEach((fn) => fn());
    },
    resize(newWidth) {
      currentWidth = newWidth;
      resizeObserver.callback();
    },
    setConsent(value) {
      savedConsent = value;
      [...(listeners.get('toolsify:consent-change') || [])].forEach((listener) => listener());
    },
    assertCleanedUp() {
      assert.equal(
        [...listeners.values()].reduce((total, set) => total + set.size, 0),
        0,
      );
      if (!fallback) assert.equal(intersectionObserver.disconnected, true);
      assert.equal(resizeObserver.disconnected, true);
    },
  };
}

const preferences = (advertising) => JSON.stringify({ preferences: { advertising } });

describe('AdSense visibility and deferred loading', () => {
  it('waits for a nonzero width and queues without needing the script loaded', () => {
    const fixture = createFixture({ width: 0 });
    fixture.attach();
    fixture.view(true);
    assert.equal(fixture.win.adsbygoogle, undefined);
    fixture.resize(320);
    assert.equal(fixture.win.adsbygoogle.length, 1);
    fixture.assertCleanedUp();
  });

  it('waits while offscreen even when width is available', () => {
    const fixture = createFixture();
    fixture.attach();
    fixture.view(false);
    fixture.resize(320);
    assert.equal(fixture.win.adsbygoogle, undefined);
    fixture.view(true);
    assert.equal(fixture.win.adsbygoogle.length, 1);
  });

  it('does not request an ad for detached DOM', () => {
    const fixture = createFixture();
    fixture.ad.isConnected = false;
    fixture.attach();
    fixture.view(true);
    assert.equal(fixture.win.adsbygoogle, undefined);
  });
});

describe('AdSense request ownership and cleanup', () => {
  it('does not duplicate a push after observer callbacks or StrictMode effect replay', () => {
    const fixture = createFixture();
    const cleanup = fixture.attach();
    fixture.view(true);
    fixture.resize(640);
    fixture.view(true);
    cleanup();
    fixture.attach();
    fixture.view(true);
    assert.equal(fixture.win.adsbygoogle.length, 1);
    fixture.assertCleanedUp();
  });

  it('releases resources on unmount and ignores queued observer callbacks', () => {
    const fixture = createFixture();
    const cleanup = fixture.attach();
    cleanup();
    fixture.assertCleanedUp();
    fixture.view(true);
    fixture.resize(640);
    assert.equal(fixture.win.adsbygoogle, undefined);
  });

  it('permits a separate request for a replacement slot DOM node', () => {
    const fixture = createFixture();
    fixture.attach();
    fixture.view(true);
    fixture.attach({ ...fixture.ad });
    fixture.view(true);
    assert.equal(fixture.win.adsbygoogle.length, 2);
  });

  it('respects the Google processed marker', () => {
    const fixture = createFixture();
    fixture.ad.hasAttribute = (name) => name === 'data-adsbygoogle-status';
    fixture.attach();
    fixture.view(true);
    assert.equal(fixture.win.adsbygoogle, undefined);
    fixture.assertCleanedUp();
  });

  it('never retries a throwing queue that may already have accepted the request', () => {
    let calls = 0;
    const fixture = createFixture({
      queue: {
        push() {
          calls += 1;
          throw new Error('Mock queue failure');
        },
      },
    });
    fixture.attach();
    fixture.view(true);
    fixture.assertCleanedUp();
    fixture.attach();
    fixture.view(true);
    assert.equal(calls, 1);
  });
});

describe('AdSense consent changes', () => {
  it('pauses on explicit refusal and resumes after a valid acceptance event', () => {
    const fixture = createFixture({ consent: preferences(false) });
    fixture.attach();
    fixture.view(true);
    assert.equal(fixture.win.adsbygoogle, undefined);
    fixture.setConsent(preferences(true));
    assert.equal(fixture.win.adsbygoogle.length, 1);
  });

  it('waits for valid preferences when stored consent is malformed', () => {
    const fixture = createFixture({ consent: 'bad json' });
    fixture.attach();
    fixture.view(true);
    assert.equal(fixture.win.adsbygoogle, undefined);
    fixture.setConsent(preferences(true));
    assert.equal(fixture.win.adsbygoogle.length, 1);
  });

  it('rechecks refusal when a hidden ad becomes wide enough', () => {
    const fixture = createFixture({ width: 0 });
    fixture.attach();
    fixture.view(true);
    fixture.setConsent(preferences(false));
    fixture.resize(320);
    assert.equal(fixture.win.adsbygoogle, undefined);
  });
});

describe('Near-viewport AdSense slots', () => {
  it('preserves the standard margin on other slots', () => {
    const fixture = createFixture();
    const cleanup = fixture.attach();
    assert.equal(fixture.margin(), '300px 0px');
    cleanup();
    fixture.assertCleanedUp();
  });

  it('waits for a visible tab and current permission, then queues only once', () => {
    const fixture = createFixture({ loading: 'near-viewport' });
    fixture.setVisibility('hidden');
    fixture.attach();
    assert.equal(fixture.margin(), '100px 0px');
    fixture.view(true);
    fixture.resize(640);
    assert.equal(fixture.win.adsbygoogle, undefined);
    fixture.setConsent(preferences(false));
    fixture.setVisibility('visible');
    assert.equal(fixture.win.adsbygoogle, undefined);
    fixture.setConsent(preferences(true));
    fixture.setVisibility('hidden');
    fixture.setVisibility('visible');
    assert.equal(fixture.win.adsbygoogle.length, 1);
    fixture.assertCleanedUp();
  });

  it('does not request a slot that left the viewport in the same observer delivery', () => {
    const fixture = createFixture({ loading: 'near-viewport' });
    const cleanup = fixture.attach();
    fixture.view(true, false);
    fixture.setVisibility('visible');
    assert.equal(fixture.win.adsbygoogle, undefined);
    cleanup();
    fixture.assertCleanedUp();
  });

  it('waits for a nearby slot even without IntersectionObserver', () => {
    const fixture = createFixture({ loading: 'near-viewport', fallback: true });
    fixture.moveTo(900);
    fixture.attach();
    assert.equal(fixture.win.adsbygoogle, undefined);
    fixture.moveTo(800);
    assert.equal(fixture.win.adsbygoogle.length, 1);
    fixture.assertCleanedUp();
  });
});
