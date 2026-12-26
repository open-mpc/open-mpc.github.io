/* Write a zip the user downloaded onto a USB stick, SD card or MPC drive, in the browser (Chrome/Edge: the File System Access API).
   The desktop installer's stick writers in a web page: nothing is uploaded, the zip is read and written on this computer.
   - folderZip(): an OpenMPC "just the folder" zip (one top folder with plugin.json) into <drive>/VST2 Plugins/<folder>/.
   - appZip(): the Plugin Manager launcher app zip (one top folder with launcher.json) into <drive>/Launchers/<folder>/.
   - stickZip(): a prebuilt stick (pinned by SHA-256, it runs as root on the MPC) onto an empty drive, like the installer.
   Used by guide.js; also loaded by tools/test_drivewrite.mjs under Node. */
var DriveWrite = (function () {
  var HOUSEKEEPING = { "system volume information": 1, "$recycle.bin": 1, ".trashes": 1, ".spotlight-v100": 1, ".fseventsd": 1, ".ds_store": 1 };
  var MAX = 128 << 20;   /* the 3.9.1 stick zip is ~70 MB; same cap as tools/site_downloads.py */

  function supported() { return typeof window !== "undefined" && typeof window.showDirectoryPicker === "function" && typeof DecompressionStream === "function"; }

  /* A zip's entries: [{name, dir, size, data()}]. Plain and deflate entries; no zip64, no encryption. */
  function readZip(buf) {
    var u = new Uint8Array(buf), v = new DataView(buf);
    if (u.length > MAX) throw new Error("That file is too big to be a Plugin Manager zip.");
    var e = -1;
    for (var i = u.length - 22; i >= Math.max(0, u.length - 65557); i--) if (v.getUint32(i, true) === 0x06054b50) { e = i; break; }
    if (e < 0) throw new Error("That file is not a zip.");
    var n = v.getUint16(e + 10, true), p = v.getUint32(e + 16, true), out = [];
    for (var k = 0; k < n; k++) {
      if (v.getUint32(p, true) !== 0x02014b50) throw new Error("The zip is damaged.");
      var flags = v.getUint16(p + 8, true), method = v.getUint16(p + 10, true), csize = v.getUint32(p + 20, true), size = v.getUint32(p + 24, true);
      var nl = v.getUint16(p + 28, true), xl = v.getUint16(p + 30, true), cl = v.getUint16(p + 32, true), off = v.getUint32(p + 42, true);
      var name = new TextDecoder().decode(u.subarray(p + 46, p + 46 + nl));
      if (flags & 1) throw new Error("The zip is encrypted.");
      if (method !== 0 && method !== 8) throw new Error("The zip uses a compression this page can't read.");
      if (csize === 0xffffffff || size === 0xffffffff) throw new Error("The zip is too large.");
      var start = off + 30 + v.getUint16(off + 26, true) + v.getUint16(off + 28, true);
      out.push(entry(name, u.subarray(start, start + csize), method, size));
      p += 46 + nl + xl + cl;
    }
    return out;
  }
  function entry(name, raw, method, size) {
    return { name: name, dir: /\/$/.test(name), size: size, data: function () {
      if (method === 0) return Promise.resolve(raw);
      var s = new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      return new Response(s).arrayBuffer().then(function (b) {
        if (b.byteLength !== size) throw new Error("The zip is damaged (" + name + ").");
        return new Uint8Array(b);
      });
    } };
  }
  function parts(name) {   /* the path's folders and file, refusing anything that could land outside the drive */
    var ps = name.replace(/\/$/, "").split("/");
    if (!name || /^\//.test(name) || /[\\:]/.test(name) || ps.some(function (x) { return x === "" || x === "." || x === ".."; }))
      throw new Error("The zip has an unsafe file name: " + name);
    return ps;
  }
  function sha256(buf) {
    return crypto.subtle.digest("SHA-256", buf).then(function (h) {
      return Array.prototype.map.call(new Uint8Array(h), function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
    });
  }

  /* The one plugin folder in a folder zip, or an error saying what is wrong. */
  function pluginFolder(entries) {
    var tops = {};
    entries.forEach(function (x) { tops[parts(x.name)[0]] = 1; });
    var t = Object.keys(tops);
    if (t.length !== 1) throw new Error("This zip doesn't hold one plugin folder. Download the Gen1 or Gen2 zip from the Plugin Manager release.");
    if (!entries.some(function (x) { return x.name === t[0] + "/plugin.json"; })) throw new Error("This zip's folder has no plugin.json, so MPC OS 3.10.1 won't load it.");
    return t[0];
  }

  function dirIn(root, ps) {
    return ps.reduce(function (pr, x) { return pr.then(function (d) { return d.getDirectoryHandle(x, { create: true }); }); }, Promise.resolve(root));
  }
  function writeAll(root, entries, prefix, progress) {
    var files = entries.filter(function (x) { return !x.dir; }), done = 0;
    return files.reduce(function (pr, x) {
      return pr.then(function () {
        var ps = prefix.concat(parts(x.name)), file = ps.pop();
        return Promise.all([dirIn(root, ps), x.data()]).then(function (r) {
          return r[0].getFileHandle(file, { create: true }).then(function (fh) { return fh.createWritable(); }).then(function (w) {
            return w.write(r[1]).then(function () { return w.close(); });
          });
        }).then(function () { done++; if (progress) progress(done, files.length); });
      });
    }, Promise.resolve()).then(function () { return files.length; });
  }
  function contents(root) {
    var it = root.values(), seen = [];
    function next() {
      return it.next().then(function (r) {
        if (r.done) return seen;
        var n = r.value.name;
        if (n.charAt(0) !== "." && !HOUSEKEEPING[n.toLowerCase()]) seen.push(n);
        return seen.length >= 3 ? seen : next();
      });
    }
    return next();   /* up to three names that make the drive "not empty", to say why */
  }
  function pick() { return window.showDirectoryPicker({ id: "mpc-drive", mode: "readwrite" }); }

  /* file: the downloaded folder zip; root: a directory handle (the drive). Resolves to the folder name. */
  function checked(buf, sha) {
    if (!sha) return Promise.resolve(buf);
    return sha256(buf).then(function (h) { if (h !== sha) throw new Error("The download didn't match its checksum. Reload the page and try again."); return buf; });
  }
  /* The file at a path on this site (same origin), with a progress callback; resolves to a file-like {arrayBuffer}. */
  function download(path, progress) {
    return fetch(path, { cache: "no-cache" }).then(function (r) {
      if (!r.ok) throw new Error("Couldn't download " + path + " (" + r.status + ").");
      var total = +r.headers.get("content-length") || 0, got = 0, chunks = [], rd = r.body.getReader();
      function pump() {
        return rd.read().then(function (x) {
          if (x.done) { var b = new Blob(chunks); return { fromSite: true, arrayBuffer: function () { return b.arrayBuffer(); } }; }
          chunks.push(x.value); got += x.value.length; if (progress) progress(got, total); return pump();
        });
      }
      return pump();
    });
  }
  function folderZip(file, root, progress, sha) {
    return file.arrayBuffer().then(function (b) { return checked(b, sha); }).then(function (buf) {
      var es = readZip(buf), folder = pluginFolder(es);
      return dirIn(root, ["VST2 Plugins"]).then(function (v) {
        return v.removeEntry(folder, { recursive: true }).catch(function () {}).then(function () { return writeAll(v, es, [], progress); });
      }).then(function () { return folder; });
    });
  }
  /* file: a launcher app zip; root: the drive. The app goes into Launchers/, where MPC OS 3.11 looks. Resolves to the folder name. */
  function appZip(file, root, progress, sha) {
    return file.arrayBuffer().then(function (b) { return checked(b, sha); }).then(function (buf) {
      var es = readZip(buf), tops = {};
      es.forEach(function (x) { tops[parts(x.name)[0]] = 1; });
      var t = Object.keys(tops);
      if (t.length !== 1 || !es.some(function (x) { return x.name === t[0] + "/launcher.json"; }))
        throw new Error("This isn't the Plugin Manager app zip (Plugin-Manager-Launcher-…-mpc.zip).");
      return dirIn(root, ["Launchers"]).then(function (l) {
        return l.removeEntry(t[0], { recursive: true }).catch(function () {}).then(function () { return writeAll(l, es, [], progress); });
      }).then(function () { return t[0]; });
    });
  }
  /* file: the stick zip; pin: {sha256, need:[paths]}; root must be empty. */
  function stickZip(file, root, pin, progress) {
    return file.arrayBuffer().then(function (buf) {
      return sha256(buf).then(function (h) {
        if (h !== pin.sha256) throw new Error("This isn't the expected stick zip (its checksum differs). Download it again from the link above.");
        var es = readZip(buf);
        es.forEach(function (x) { parts(x.name); });
        pin.need.forEach(function (n) { if (!es.some(function (x) { return x.name === n; })) throw new Error("The stick zip is missing " + n + "."); });
        return contents(root).then(function (found) {
          if (found.length) throw new Error("That drive isn't empty (it has " + found.join(", ") + "). The stick runs on the MPC, so it must hold only its own files: pick an empty, freshly formatted USB stick.");
          return writeAll(root, es, [], progress);
        });
      });
    });
  }
  return { supported: supported, pick: pick, download: download, readZip: readZip, pluginFolder: pluginFolder, folderZip: folderZip, appZip: appZip, stickZip: stickZip, sha256: sha256 };
})();
if (typeof module !== "undefined") module.exports = DriveWrite;

/* Install page guide: the desktop installer's questions (model, MPC OS), then the steps for this MPC with the download it needs.
   Runs only on a page with the guide block (catalog_md "::: guide"). Everything it says is also in the page below it. */
(function () {
  var root = document.getElementById("guide");
  if (!root) return;
  var REL = "https://github.com/open-mpc/mpc-vst-plugins/releases";
  var APP = "https://github.com/open-mpc/plugin-manager/releases/download/plugin-manager-app-v3.0.0/Plugin-Manager-Launcher-3.0.0-mpc.zip";   /* 3.0, the launcher app for MPC OS 3.11+ */
  var OLD = "https://github.com/open-mpc/plugin-manager/releases/download/plugin-manager-g2-v2.6.1/Plugin-Manager-G2-2.6.1-mpc-sdk.zip";   /* 2.6.1, the last version for MPC OS 3.10.1 */
  var HERE = "on your computer", MPC = "on the MPC";
  var GROUPS = [["Gen1", 1, ["MPC Live / Live II", "MPC One / One+", "MPC X / X SE", "MPC Key 61 / Key 37", "Akai Force"]],
                ["Gen2", 2, ["MPC Live III", "MPC One G2", "MPC Key G2", "MPC XL"]]];
  var S = {}, hist = [];

  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; }
  function link(text, href, cls) { var a = el("a", cls, text); a.href = href; return a; }
  function opt(title, sub, fn) {
    var b = el("button", "gopt"); b.type = "button";
    var s = el("span"); s.appendChild(el("b", null, title)); if (sub) s.appendChild(el("small", null, sub));
    b.appendChild(s); b.onclick = function () { hist.push(JSON.stringify(S)); fn(); draw(); }; return b;
  }
  function computer() {
    var u = navigator.userAgent;
    if (/Windows/.test(u)) return ["Windows", "-windows.zip"];
    if (/Mac OS X/.test(u)) return ["Mac", "-mac-apple-silicon.tar.gz (Apple chip) or -mac-intel.tar.gz (Intel)"];
    if (/Linux/.test(u) && !/Android/.test(u)) return ["Linux", "-linux.tar.gz"];
    return null;
  }
  function parts(li, p) { (typeof p === "string" ? [p] : p).forEach(function (x) { li.appendChild(typeof x === "string" ? document.createTextNode(x) : x); }); }
  function plan(list) {   /* [[text or parts, where, what happens next], ...] as the installer's numbered steps */
    var ol = el("ol", "gplan");
    list.forEach(function (s) { var li = el("li"), sp = el("span"); parts(sp, s[0]); if (s[2]) sp.appendChild(el("em", "gthen", s[2])); li.appendChild(sp); if (s[1]) li.appendChild(el("small", null, s[1])); ol.appendChild(li); });
    return ol;
  }
  function card(step, of, q, sub) {
    var c = el("section", "gcard"), dots = el("div", "gdots");
    for (var i = 1; i <= of; i++) dots.appendChild(el("i", i <= step ? "on" : null));
    c.appendChild(dots); c.appendChild(el("h2", "gq", q)); if (sub) c.appendChild(el("p", "gsub", sub));
    return c;
  }
  function nav(c) {
    var n = el("div", "gnav");
    if (hist.length) { var b = el("button", "gback", "Back"); b.type = "button"; b.onclick = function () { S = JSON.parse(hist.pop()); draw(); }; n.appendChild(b); }
    if (S.model) n.appendChild(el("span", "gfor", S.model + (S.os ? " · MPC OS " + (S.os === "app" ? "3.11 or later" : S.os === "new" ? "3.10.1" : S.os === "2x" ? "2.x" : "3.0 to 3.9.1") : "")));
    c.appendChild(n);
  }
  function installer(c, why) {
    var b = el("div", "gdl"), k = computer();
    b.appendChild(link("Download the desktop installer app", REL + "/latest", "gbtn"));
    var p = el("p", "gsub", why + " " + (k ? "For " + k[0] + ", get the file ending in " + k[1] + ". " : "") + "Unpack it and double-click mpc-installer. ");
    p.appendChild(link("How to start it", "#the-desktop-installer-app")); b.appendChild(p); c.appendChild(b);
  }

  var DL = null;   /* dl/downloads.json: the files this site publishes (tools/site_downloads.py); none on a local preview */
  /* The write box: with the app zip on this site, one button (choose the drive; the page downloads and writes). Otherwise, or as a
     fallback, choose the zip you downloaded, then the drive. */
  function writer(c, dl) {
    var box = el("div", "gwrite");
    box.appendChild(el("b", null, "Write it to a USB stick or SD card from this page (Chrome or Edge)"));
    if (typeof DriveWrite === "undefined" || !DriveWrite.supported()) {
      var brave = navigator.brave && typeof navigator.brave.isBrave === "function";
      var m = el("p", "gsub", brave ? "Brave turns this off. To use it, open " : "Writing from this page needs Chrome or Edge on a computer. Copy it yourself instead: see the steps below.");
      if (brave) { m.appendChild(el("code", null, "brave://flags/#file-system-access-api")); m.appendChild(document.createTextNode(", set it to Enabled and relaunch Brave. Or copy it yourself.")); }
      box.appendChild(m);
      c.appendChild(box); return;
    }
    var st = el("p", "gstatus"), f = null, row = el("div", "gwrow"), all = [];
    function go(getFile) {
      DriveWrite.pick().then(function (root) {
        all.forEach(function (b) { b.disabled = true; });
        st.className = "gstatus"; st.textContent = "Getting the files…";
        return getFile(function (d, n) { st.textContent = "Downloading: " + (d / 1048576).toFixed(1) + (n ? " of " + (n / 1048576).toFixed(1) : "") + " MB"; }).then(function (file) {
          st.textContent = "Writing to " + root.name + "…";
          return DriveWrite.appZip(file, root, function (d, n) { st.textContent = "Writing to " + root.name + ": " + d + " of " + n + " files"; }, file.fromSite ? dl.sha256 : null);
        }).then(function (folder) { st.className = "gstatus ok"; st.textContent = "Done: Launchers/" + folder + " is on " + root.name + ". Eject the drive before you unplug it, then follow the steps."; });
      }).catch(function (e) {
        if (e && e.name === "AbortError") return;
        st.className = "gstatus bad"; st.textContent = (e && e.message) || String(e);
      }).then(function () { all.forEach(function (b) { b.disabled = b.dataset.need === "file" && !f; }); });
    }
    box.appendChild(el("p", "gsub", "Plug a USB stick or SD card into this computer, then choose it. The page makes a Launchers folder on it and puts the app inside."));
    if (dl) {
      var one = el("button", "gbtn", "Choose the drive and write"); one.type = "button"; all.push(one);
      one.onclick = function () { go(function (p) { return DriveWrite.download(dl.path, p); }); };
      row.appendChild(one); box.appendChild(row);
    }
    var inp = el("input"); inp.type = "file"; inp.accept = ".zip"; inp.hidden = true;
    var pz = el("button", "gback", "1. Choose the downloaded zip"), pd = el("button", dl ? "gback" : "gbtn", "2. Choose the drive and write");
    pz.type = pd.type = "button"; pd.disabled = true; pd.dataset.need = "file"; all.push(pd);
    inp.onchange = function () { f = inp.files[0] || null; pd.disabled = !f; st.className = "gstatus"; st.textContent = f ? "Zip: " + f.name : ""; };
    pz.onclick = function () { inp.click(); };
    pd.onclick = function () { go(function () { return Promise.resolve(f); }); };
    var r2 = el("div", "gwrow"); r2.appendChild(pz); r2.appendChild(pd); r2.appendChild(inp);
    if (dl) { var fb = el("details", "gothers"); fb.appendChild(el("summary", null, "Or use a zip you downloaded")); fb.appendChild(r2); box.appendChild(fb); }
    else box.appendChild(r2);
    box.appendChild(st); c.appendChild(box);
  }

  function draw() {
    root.textContent = "";
    var c;
    if (!S.model) {
      c = card(1, 3, "Which MPC do you have?", "A couple of questions, then the steps for your MPC.");
      GROUPS.forEach(function (g) {
        c.appendChild(el("div", "ggrp", g[0]));
        var m = el("div", "gmodels");
        g[2].forEach(function (name) { m.appendChild(opt(name, "", function () { S.model = name; S.gen = g[1]; S.force = /Force/.test(name); })); });
        c.appendChild(m);
      });
    } else if (!S.os) {
      c = card(2, 3, "Which MPC OS is on it?", "On the MPC: Menu > Preferences > Info shows the version.");
      var o = el("div", "gopts");
      o.appendChild(opt("3.11 or later", "", function () { S.os = "app"; }));
      o.appendChild(opt("3.10.1", "Preferences has an Enhancements page", function () { S.os = "new"; }));
      o.appendChild(opt("3.0 to 3.9.1", "", function () { S.os = "old"; }));
      o.appendChild(opt("2.x", "", function () { S.os = "2x"; }));
      c.appendChild(o);
    } else if (S.os === "2x") {
      c = card(3, 3, "MPC OS 2.x: install over SSH", "The Plugin Manager and its stick need MPC OS 3.x. On 2.x you install plugins over SSH (root SSH access to the MPC).");
      c.appendChild(plan([["In the catalog, pick plugins whose card says MPC OS: 2.x and 3.x", HERE, "Plugins made only for 3.x don't show their screen on 2.x."],
        ["Install them with the desktop installer app over Wi-Fi: choose 2.x, then Connect with the MPC's IP address and pick plugins", HERE, "It warns you before installing a plugin made only for 3.x. MPC restarts once."]]));
      installer(c, "The desktop installer app installs over SSH.");
      var x2 = el("p", "gsub", "Or update the MPC to MPC OS 3.x first, or install by hand: ");
      x2.appendChild(link("MPC OS 2.x", "#mpc-os-2-x")); c.appendChild(x2);
    } else if (S.os === "app") {
      var zip = "Plugin-Manager-Launcher-3.0.0-mpc.zip";   /* one zip for every MPC and the Force */
      c = card(3, 3, "Put Plugin Manager 3.0 on your MPC", "An app with its own tile in the mode menu. Save your project before you start.");
      c.appendChild(el("p", "gstatus bad", "Known problem with 3.0.0 on a USB stick or SD card: tapping the Plugin Manager tile may drop you back to the main screen. You have not done anything wrong. A fix is coming in 3.0.1."));
      var had = el("p", "gsub", "Already have the old Manager on a track? Just open Addins in it and install Plugin Manager 3. ");
      had.appendChild(link("Moving from an older Manager", "#already-have-an-older-manager")); c.appendChild(had);
      writer(c, DL && DL["pm-app"]);
      var internal = /Live III|XL/.test(S.model);
      c.appendChild(plan([[["Put the app on a drive: use the button above, or download ", link(zip, APP), ", unzip it and copy the plugin-manager folder into a folder called ", el("code", null, "Launchers"), " at the top of an SD card or USB drive"], HERE,
          internal ? "On this MPC you can use the internal drive instead: connect in Controller Mode and use a Launchers folder at the top of MPC User." : ""],
        ["Put the card or drive in the MPC and leave it there", MPC, "The app runs from it."],
        ["Menu > Preferences > Enhancements: tick Enable Enhancements and External Plugin Support, and accept the warning. Leave Launchers ticked", MPC],
        ["Open the mode menu, go to the page after the last page of modes and tap Plugin Manager", MPC],
        ["On the first run, choose OK to install the small display add-in", MPC, "MPC restarts once. The Manager then opens without stopping MPC. Akai does not support the add-in: Not now skips it, and MPC stops while the Manager is open."]]));
    } else if (S.os === "new") {
      c = card(3, 3, "Plugin Manager 3.0 needs MPC OS 3.11", "Update your MPC to 3.11 for the new app. To stay on 3.10.1, use 2.6.1, the last version for it.");
      c.appendChild(plan([["Menu > Preferences > Enhancements: tick Enable Enhancements and External Plugin Support, accept the warning, wait a few seconds, then restart", MPC],
        [["Download ", link("Plugin-Manager-G2-2.6.1-mpc-sdk.zip", OLD), " and unzip it"], HERE, "You get one folder, OpenMPC - VST - Plugin Manager."],
        [["Copy that folder into a folder called ", el("code", null, "VST2 Plugins"), " on an SD card, USB drive or the MPC"], HERE],
        ["Add a Plugin track and choose External VST Plugins > OpenMPC > Plugin Manager", MPC]]));
      var m3 = el("p", "gsub", ""); m3.appendChild(link("More detail", "#mpc-os-3-10-1-and-earlier")); c.appendChild(m3);
    } else {
      c = card(3, 3, "Plugin Manager 3.0 needs MPC OS 3.11", "Update your MPC to 3.11 for the new app. To stay on your version, the desktop installer app makes a USB stick with the older Plugin Manager.");
      installer(c, "Choose 3.9.1 or earlier and follow it to Plugin Manager stick.");
      var adv = el("p", "gsub", "With root SSH the same app also installs plugins over Wi-Fi: ");
      adv.appendChild(link("details", "#installing-over-wi-fi-with-the-app-mpc-os-3-9-1-or-earlier")); c.appendChild(adv);
    }
    nav(c); root.appendChild(c);
  }
  root.hidden = false;
  draw();
  if (typeof fetch === "function") fetch("dl/downloads.json", { cache: "no-cache" }).then(function (r) { return r.ok ? r.json() : null; })
    .then(function (d) { if (d) { DL = d; draw(); } }).catch(function () {});
})();
