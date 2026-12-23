const fs = require('fs');
const path = require('path');
const babel = require('@babel/core');
const esbuild = require('esbuild');

const rootDir = path.resolve(__dirname, '..');
const pubDir = path.join(rootDir, 'public');
const srcPath = path.join(pubDir, 'app.js');
const outMinPath = path.join(pubDir, 'app.min.js');
const outTvPath = path.join(pubDir, 'app.tv.js');
const cssSrcPath = path.join(pubDir, 'styles.css');
const cssMinPath = path.join(pubDir, 'styles.min.css');
const regPath = require.resolve('regenerator-runtime/runtime.js');

const polyfills = `/* Smart TV / Media Station X / Older WebView Polyfills (Chrome 49+ / WebOS / Tizen / VIDAA) */
(function () {
  if (typeof window !== 'undefined' && typeof window.globalThis === 'undefined') {
    window.globalThis = window;
  }
  if (typeof Object.entries !== 'function') {
    Object.entries = function (obj) {
      var keys = Object.keys(obj);
      var res = new Array(keys.length);
      for (var i = 0; i < keys.length; i++) res[i] = [keys[i], obj[keys[i]]];
      return res;
    };
  }
  if (typeof Object.values !== 'function') {
    Object.values = function (obj) {
      var keys = Object.keys(obj);
      var res = new Array(keys.length);
      for (var i = 0; i < keys.length; i++) res[i] = obj[keys[i]];
      return res;
    };
  }
  if (typeof Object.fromEntries !== 'function') {
    Object.fromEntries = function (entries) {
      var obj = {};
      if (!entries) return obj;
      for (var i = 0; i < entries.length; i++) {
        if (entries[i] && entries[i].length >= 2) obj[entries[i][0]] = entries[i][1];
      }
      return obj;
    };
  }
  if (!Array.prototype.includes) {
    Array.prototype.includes = function (search, start) {
      var len = this.length >>> 0;
      var i = Math.max(start >= 0 ? start : len + (start || 0), 0);
      for (; i < len; i++) {
        if (this[i] === search || (search !== search && this[i] !== this[i])) return true;
      }
      return false;
    };
  }
  if (typeof Element !== 'undefined' && Element.prototype) {
    if (!Element.prototype.matches) {
      Element.prototype.matches = Element.prototype.webkitMatchesSelector || Element.prototype.msMatchesSelector || function (s) {
        var m = (this.document || this.ownerDocument).querySelectorAll(s);
        var i = m.length;
        while (--i >= 0 && m.item(i) !== this) {}
        return i > -1;
      };
    }
    if (!Element.prototype.closest) {
      Element.prototype.closest = function (s) {
        var el = this;
        while (el && el.nodeType === 1) {
          if (el.matches(s)) return el;
          el = el.parentElement || el.parentNode;
        }
        return null;
      };
    }
  }
  if (typeof window.URLSearchParams !== 'function') {
    window.URLSearchParams = function (init) {
      this._map = {};
      var str = String(init || '').replace(/^\\?/, '');
      if (str) {
        var parts = str.split('&');
        for (var i = 0; i < parts.length; i++) {
          if (!parts[i]) continue;
          var eq = parts[i].indexOf('=');
          var k = decodeURIComponent((eq >= 0 ? parts[i].slice(0, eq) : parts[i]).replace(/\\+/g, ' '));
          var v = eq >= 0 ? decodeURIComponent(parts[i].slice(eq + 1).replace(/\\+/g, ' ')) : '';
          this._map[k] = v;
        }
      }
    };
    window.URLSearchParams.prototype.get = function (k) {
      return Object.prototype.hasOwnProperty.call(this._map, k) ? this._map[k] : null;
    };
    window.URLSearchParams.prototype.set = function (k, v) {
      this._map[String(k)] = String(v);
    };
    window.URLSearchParams.prototype.delete = function (k) {
      delete this._map[String(k)];
    };
    window.URLSearchParams.prototype.has = function (k) {
      return Object.prototype.hasOwnProperty.call(this._map, k);
    };
    window.URLSearchParams.prototype.toString = function () {
      var out = [];
      for (var k in this._map) {
        if (Object.prototype.hasOwnProperty.call(this._map, k)) {
          out.push(encodeURIComponent(k) + '=' + encodeURIComponent(this._map[k]));
        }
      }
      return out.join('&');
    };
  }
  if (typeof Promise !== 'undefined' && !Promise.prototype.finally) {
    Promise.prototype.finally = function (cb) {
      var P = this.constructor;
      return this.then(
        function (val) { return P.resolve(cb()).then(function () { return val; }); },
        function (err) { return P.resolve(cb()).then(function () { throw err; }); }
      );
    };
  }
  if (!Array.prototype.flat) {
    Array.prototype.flat = function (depth) {
      var d = depth === undefined ? 1 : Number(depth);
      var flatten = function (arr, lvl) {
        var out = [];
        for (var i = 0; i < arr.length; i++) {
          if (Array.isArray(arr[i]) && lvl > 0) out = out.concat(flatten(arr[i], lvl - 1));
          else out.push(arr[i]);
        }
        return out;
      };
      return flatten(this, d);
    };
  }
  if (!String.prototype.replaceAll) {
    String.prototype.replaceAll = function (search, replacement) {
      if (search instanceof RegExp) return this.replace(search, replacement);
      return this.split(String(search)).join(String(replacement));
    };
  }
  if (typeof NodeList !== 'undefined' && NodeList.prototype && !NodeList.prototype.forEach) {
    NodeList.prototype.forEach = Array.prototype.forEach;
  }
  if (typeof window.CSS === 'undefined') window.CSS = {};
  if (typeof window.CSS.escape !== 'function') {
    window.CSS.escape = function (val) {
      return String(val).replace(/([^a-zA-Z0-9_-])/g, '\\\\$1');
    };
  }
  if (typeof window.AbortController === 'undefined') {
    window.AbortController = function () {
      this.signal = { aborted: false, addEventListener: function () {}, removeEventListener: function () {} };
      this.abort = function () { this.signal.aborted = true; };
    };
  }
})();
`;

const source = fs.readFileSync(srcPath, 'utf8');
const regSource = fs.readFileSync(regPath, 'utf8');

// 1. Modern minified app.min.js (Desktop, Mobile, Modern Smart TVs)
const modernMin = esbuild.transformSync(source, {
  loader: 'js',
  minify: true,
  legalComments: 'none',
  drop: ['debugger'],
  target: 'es2020'
});
fs.writeFileSync(outMinPath, modernMin.code, 'utf8');
console.log('Built', outMinPath, '(' + Math.round(modernMin.code.length / 1024) + ' KB)');

// 2. Legacy Smart TV / MSX ES5 bundle (Chrome 49+ / Tizen / WebOS), Babel + esbuild minified
const result = babel.transformSync(source, {
  filename: 'app.js',
  presets: [
    ['@babel/preset-env', {
      targets: { chrome: '49' },
      modules: false
    }]
  ],
  compact: true,
  comments: false
});

if (!result || !result.code) {
  throw new Error('Babel transform returned empty output');
}

const rawTvBundle = polyfills + '\n' + regSource + '\n' + result.code + '\n';
const tvMin = esbuild.transformSync(rawTvBundle, {
  loader: 'js',
  minifyWhitespace: true,
  minifyIdentifiers: true,
  minifySyntax: true,
  legalComments: 'none',
  drop: ['debugger'],
  target: 'es2015'
});
fs.writeFileSync(outTvPath, tvMin.code, 'utf8');
console.log('Built', outTvPath, '(' + Math.round(tvMin.code.length / 1024) + ' KB)');

// 3. Minified styles.min.css (target chrome49/safari11 so esbuild NEVER emits `inset:` or 8-digit `#rrggbbaa` that break LG WebOS / TCL / Tizen!)
const cssSrc = fs.readFileSync(cssSrcPath, 'utf8');
const cssMin = esbuild.transformSync(cssSrc, {
  loader: 'css',
  minify: true,
  legalComments: 'none',
  target: ['chrome49', 'safari11']
});
fs.writeFileSync(cssMinPath, cssMin.code, 'utf8');
console.log('Built', cssMinPath, '(' + Math.round(cssMin.code.length / 1024) + ' KB)');

// 4. Minified language packs (tr.min.js, de.min.js, en.min.js)
for (const langCode of ['tr', 'de', 'en']) {
  const inFile = path.join(pubDir, `${langCode}.js`);
  const outFile = path.join(pubDir, `${langCode}.min.js`);
  if (!fs.existsSync(inFile)) continue;
  const code = fs.readFileSync(inFile, 'utf8');
  const min = esbuild.transformSync(code, { loader: 'js', minify: true, legalComments: 'none', target: 'es5' });
  fs.writeFileSync(outFile, min.code, 'utf8');
  console.log('Built', outFile, '(' + Math.round(min.code.length / 1024) + ' KB)');
}
