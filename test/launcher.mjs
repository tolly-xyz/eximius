// Let zaty start a small stand-in for Chromium. It reads the *installed*
// native manifest, starts that binary and writes a synthetic NetLog to the FIFO.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { createServer } from "node:net";
import { endianness, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { once } from "node:events";

const read = file => JSON.parse(readFileSync(file));
const cmd = process.argv.slice(2);
const profile = process.env.ZATY_PROFILE_DIR;
const host = "NativeMessagingHosts/xyz.tolly.zatypota.json";
const digest = data => createHash("sha256").update(data).digest();
const hex = data => digest(data).toString("hex");

async function peer() {
  const version = process.env.TEST_BROWSER_VERSION || "Chromium 140.0.0.0";
  if (cmd.includes("--version")) return console.log(version);
  if (process.env.LAUNCH_COUNT) {
    appendFileSync(process.env.LAUNCH_COUNT, "1");
    if (existsSync(join(profile,"pause"))) await new Promise(done => setTimeout(done,300));
  }
  const launch = read(join(profile, "launch.json"));
  const { path, allowed_origins } = read(join(launch.user_data_dir, host));
  assert.ok(path.endsWith("/zaty-server"));
  const root = join(profile, "extension");
  const m = read(join(root, "manifest.json"));
  const id = hex(Buffer.from(m.key, "base64")).slice(0, 32)
    .replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)));
  assert.deepEqual(allowed_origins, ["chrome-extension://" + id + "/"]);
  assert.ok(statSync(join(root, m.background.service_worker)).size > 100);
  assert.equal(m.permissions.includes("webRequest"), launch.network);
  if (version.startsWith("Google Chrome ")) {
    assert.ok(!cmd.some(arg => arg.startsWith("--load-extension=")));
    if (process.platform === "linux") {
      const prof = cmd.find(arg => arg.startsWith("--profile-directory="))?.slice(20) || "Default";
      const prefs = read(join(launch.user_data_dir, prof, "Preferences"));
      assert.equal(prefs.extensions.ui.developer_mode, true);
      assert.equal(prefs.extensions.settings[id].location, 4);
      assert.equal(prefs.extensions.settings[id].newAllowFileAccess, true);
      assert.equal(prefs.extensions.settings[id].path, root);
    }
  } else {
    assert.ok(cmd.includes("--load-extension=" + root));
    assert.deepEqual(read(join(root, "settings.json")), {sites: ["example.test"]});
    assert.ok(cmd.includes("--headless=new"));
    assert.ok(cmd.includes("--from-profile"));
  }
  let fd;
  if (launch.network) {
    fd = openSync(join(profile, "traffic/log"), "w");
    writeSync(fd, '{"constants":{"logEventTypes":{"URL_REQUEST_START_JOB":1,"URL_REQUEST_JOB_FILTERED_BYTES_READ":2}},\n');
  }
  const child = spawn(path, allowed_origins, {stdio:["pipe", "pipe", "inherit"]});
  process.on("SIGTERM", () => {
    child.stdin.end();
    if (fd !== undefined) closeSync(fd);
  });
  const send = msg => {
    const data = Buffer.isBuffer(msg) ? msg : Buffer.from(JSON.stringify(msg));
    const head = Buffer.alloc(4);
    head["writeUInt32" + endianness()](data.length);
    child.stdin.write(Buffer.concat([head, data]));
  };
  let data = Buffer.alloc(0);
  let synced = false;
  let current = false;
  for await (const chunk of child.stdout) {
    data = Buffer.concat([data, chunk]);
    while (data.length >= 4) {
      const n = data["readUInt32" + endianness()]();
      if (data.length < n + 4) break;
      const msg = JSON.parse(data.subarray(4, n + 4));
      data = data.subarray(4 + n);
      if (msg.listening) {
        if (!launch.network) continue;
        send(Buffer.from("{malformed"));
        send({traffic:{sync:3}});
        const url = "http://127.0.0.1:" + msg.listening + msg.push;
        const res = await fetch(url);
        assert.equal(res.headers.get("x-content-type-options"), "nosniff");
        const reader = res.body.getReader();
        const {value} = await reader.read();
        const event = (type, params) => writeSync(fd, JSON.stringify({type, phase:1, source:{id:15}, params}) + ",\n");
        event(1, {url,method:"GET"});
        event(2, {bytes:Buffer.from(value).toString("base64")});
        await reader.cancel();
      } else if (msg.traffic) {
        assert.equal(msg.traffic.line, 2);
        if (msg.traffic.synced === 3) {
          assert.equal(msg.traffic.problem, undefined);
          closeSync(fd);
          fd = undefined;
          send({traffic:{sync:4}});
        } else {
          assert.equal(msg.traffic.synced, 4);
          assert.match(msg.traffic.problem, /stopped writing/);
          synced = true;
        }
      } else {
        if (msg.cancel) continue;
        const reply = value => send({id:msg.id, status:200, type:"application/json", body:JSON.stringify(value)});
        const tab = {id:4, title:synced ? "synced" : "ready", url:"about:blank", current:false};
        const blank = {id:5, title:"blank", url:"about:blank", current:true};
        switch (msg.command.op) {
          case "wait":
            // Keep this request pending until the client cancels.
            writeFileSync(join(profile,"waiting"),"");
            break;
          case "type":
            assert.equal(msg.command.args.text, "-");
            reply(tab);
            break;
          case "upload":
            assert.equal(readFileSync(msg.command.args.files[0],"utf8"), "safe");
            reply(tab);
            break;
          case "run":
            assert.equal(msg.command.args.args.key, "-");
            assert.equal(msg.command.args.tab, undefined);
            if (msg.command.args.name === "stream")
              send({id:msg.id,status:200,type:"application/x-ndjson",body:'{"value":42}\n'});
            else reply(msg.command.args.args.key);
            break;
          case "tabs":
            reply(current ? [tab, blank] : [tab]);
            break;
          case "open":
            if (msg.command.args.capture) {
              assert.ok(launch.network);
              assert.deepEqual(msg.command.args, {
                url:"https://example.test/path", capture:{match:"/api",types:["fetch","websocket"]},
              });
              reply({...tab,title:"capturing",current:true});
              break;
            }
            assert.equal(current, false);
            assert.equal(msg.command.args.url, "about:blank");
            current = true;
            reply(blank);
            break;
          case "close_tab":
            assert.ok(current);
            current = false;
            reply({});
            break;
          case "start":
            if (msg.tab === "4") {
              assert.equal(current, false);
              assert.deepEqual(msg.command.args, {match:"foo", types:["fetch","websocket"]});
            }
            else assert.ok(msg.tab === "current" && current);
            reply({});
            break;
          case "follow":
            assert.ok(msg.tab === "current" && current);
            send({id:msg.id, status:200, type:"application/x-ndjson", body:'{"value":42}\n'});
            break;
          default:
            assert.fail(msg.command.op);
        }
      }
    }
  }
}

async function test() {
  const base = mkdtempSync(join(tmpdir(), "zaty-launch-"));
  const executable = join(base, "chromium");
  const env = {...process.env, XDG_CONFIG_HOME:base, XDG_DATA_HOME:join(base,"data"),
    ZATY_PROFILE:"fixture", TEST_NODE:process.execPath, TEST_SCRIPT:import.meta.filename};
  delete env.ZATY_TAB;
  const run = (...args) => promisify(execFile)(process.env.ZATY || resolve("target/debug/zaty"), args, {env,timeout:10000});
  writeFileSync(executable, '#!/bin/sh\nexec "$TEST_NODE" "$TEST_SCRIPT" --peer "$@"\n', {mode:0o700});
  const configs = join(base,"zatypota/profiles");
  mkdirSync(configs,{recursive:true});
  const listener = createServer().listen(0,"127.0.0.1");
  await once(listener,"listening");
  const {port} = listener.address();
  listener.close();
  await once(listener,"close");
  assert.match((await run("list")).stdout, /^default +not running$/m);
  writeFileSync(join(configs,"fixture.toml"),`
[browser]
executable = ${JSON.stringify(executable)}
headless = true
flags = ["--from-profile"]

[server]
port = ${port}

[extension]
sites = ["example.test"]
`);
  const dir = join(env.XDG_DATA_HOME,"zatypota/profiles/fixture");
  const manifest = () => read(join(dir,"extension/manifest.json"));
  try {
    for (const args of [["goto","/bad"],["run","nope","foo"],["network","start","--type","bogus"],["tabs"],["snapshot"]]) {
      await assert.rejects(run(...args));
      assert.ok(!existsSync(join(dir,"launch.json")));
    }
    for (const prefix of [[], ["-p","fixture"]]) {
      assert.match((await run(...prefix,"goto","about:blank")).stderr,/opened fixture/);
      assert.equal(read(join(dir,"launch.json")).network,false);
      await run("close");
    }
    await run("open","--","--extra");
    const first = manifest();
    const token = readFileSync(join(dir,"token"),"utf8");
    assert.equal(statSync(join(dir,"token")).mode & 0o777,0o600);
    assert.equal(read(join(dir,"launch.json")).port,port);
    assert.deepEqual(read(join(dir,"launch.json")).flags,["--from-profile","--extra"]);
    assert.match((await run("tabs")).stdout,/ready/);
    // Enabling recording restarts the browser with no selected tab.
    await run("network", "start");
    assert.match((await run("tabs")).stdout, /^\* 5  blank/m);
    await run("close-tab");
    const second = manifest();
    assert.equal(first.key,second.key);
    assert.notEqual(first.version,second.version);
    assert.equal(readFileSync(join(dir,"token"),"utf8"),token);
    assert.deepEqual(read(join(dir,"launch.json")).flags,["--from-profile","--extra"]);
    let synced = false;
    for (let i=0; i<30 && !synced; i++) {
      synced = (await run("tabs")).stdout.includes("synced");
      if (!synced) await new Promise(resolve => setTimeout(resolve,50));
    }
    assert.ok(synced,"native host did not observe the NetLog marker");
    const opened = await run("open", "https://example.test/path", "--capture", "--match", "/api", "--type=fetch,websocket");
    assert.match(opened.stdout, /capturing/);
    await run("network", "start", "foo", "--type=fetch,websocket", "--tab", "4");
    await run("network", "start");
    await run("network", "start"); // reuse the current tab
    await run("close-tab");
    assert.equal((await run("network", "follow")).stdout, "42\n");
    await run("close");

    // Branded Google Chrome omits --load-extension and registers via Preferences on Linux.
    const chromeExe = join(base, "google-chrome-stable");
    writeFileSync(chromeExe, '#!/bin/sh\nTEST_BROWSER_VERSION="Google Chrome 159.0.8154.112" exec "$TEST_NODE" "$TEST_SCRIPT" --peer "$@"\n', {mode:0o700});
    await run("open", "chrome-prof", "--headless", "--browser", chromeExe, "--", "--profile-directory=Work");
    assert.match((await run("-p", "chrome-prof", "tabs")).stdout, /ready/);
    await run("close", "chrome-prof");
    // Switching an existing profile dir from Chrome to Chromium is rejected.
    await assert.rejects(run("open", "chrome-prof", "--headless", "--browser", executable), /created for chrome/);

    console.log("ok    profile, manifest, restart, identity, NetLog sync and EOF, capture tab selection, Chrome registration");
  } catch (e) {
    if (existsSync(join(dir,"log"))) console.error(readFileSync(join(dir,"log"),"utf8"));
    throw e;
  } finally {
    await run("close").catch(() => {});
    rmSync(base,{recursive:true,force:true});
  }
}
if (cmd[0] === "--peer") await peer();
else await test();
