import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

export function connect(zaty, env, ...args) {
  const child = spawn(zaty, ["mcp", ...args], {env, stdio:["pipe","pipe","inherit"]});
  const exit = new Promise(done => child.once("close", done));
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  let seq = 100;
  const raw = line => child.stdin.write(line + "\n");
  const send = (method, params, id) => raw(JSON.stringify({jsonrpc:"2.0",method,params,id}));
  async function next() {
    const timer = setTimeout(() => child.kill(), 10000);
    const frame = await lines.next();
    clearTimeout(timer);
    assert.ok(!frame.done, "unexpected MCP EOF or timeout");
    const msg = JSON.parse(frame.value);
    assert.equal(msg.jsonrpc,"2.0");
    return msg;
  }
  async function request(method, params={}, code) {
    const id = ++seq;
    send(method, params, id);
    const msg = await next();
    assert.equal(msg.id,id);
    assert.equal(msg.error?.code,code,JSON.stringify(msg.error));
    return msg.result;
  }
  async function call(name, args={}, failed=false) {
    const result = await request("tools/call",{name,arguments:args,_meta:{}});
    assert.equal(result.isError,failed,result.content[0].text);
    return result.content[0];
  }
  async function end() {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 5000);
    assert.equal(await exit,0);
    clearTimeout(timer);
    assert.ok((await lines.next()).done, "unexpected extra reply");
  }
  return {request,call,raw,send,next,end};
}

async function test() {
  const dir = mkdtempSync(join(tmpdir(),"zaty-mcp-"));
  const env = {...process.env, XDG_DATA_HOME:join(dir,"data"), XDG_CONFIG_HOME:dir,
    TEST_NODE:process.execPath, TEST_SCRIPT:resolve("test/launcher.mjs"), ZATY_PROFILE:"mock",
    LAUNCH_COUNT:join(dir,"count")};
  const zaty = process.env.ZATY || resolve("target/debug/zaty");
  const profiles = join(dir,"zatypota/profiles");
  const data = join(env.XDG_DATA_HOME,"zatypota/profiles/mock");
  const plugins = join(dir,"zatypota/plugins");
  const uploads = join(dir,"safe");
  const executable = join(dir,"chromium");
  for (const path of [profiles,plugins,uploads]) mkdirSync(path,{recursive:true});
  writeFileSync(executable, '#!/bin/sh\nexec "$TEST_NODE" "$TEST_SCRIPT" --peer "$@"\n',{mode:0o700});
  writeFileSync(join(profiles,"mock.toml"),`
[browser]
executable = ${JSON.stringify(executable)}
headless = true
flags = ["--from-profile"]

[extension]
sites = ["example.test"]
`);
  writeFileSync(join(plugins,"demo.js"),"// @action go\n// @arg key\n// @action stream\n// @arg key\n");
  writeFileSync(join(uploads,"inside"),"safe");
  symlinkSync(executable,join(uploads,"link"));
  try {
    for (const version of ["2024-11-05","2025-03-26"]) {
      const host = connect(zaty,env);
      const init = await host.request("initialize",{protocolVersion:version});
      assert.equal(init.protocolVersion,version==="2024-11-05"?version:"2025-06-18");
      await host.end();
    }
    const {request,call,raw,next,send,end} = connect(zaty,env,"--upload-dir",uploads,"--","--extra");
    raw("{bad");
    assert.equal((await next()).error.code,-32700);
    raw("x".repeat(4*1024*1024+1));
    assert.equal((await next()).error.code,-32700);
    for (const id of [false,null,1.25]) {
      send("ping",{},id);
      assert.equal((await next()).error.code,-32600);
    }
    await request("ping");
    for (const method of ["tools/list","tools/call"]) await request(method,{},-32002);
    const init = await request("initialize",{protocolVersion:"2025-06-18"});
    assert.equal(init.protocolVersion,"2025-06-18");
    assert.equal(init.serverInfo.name,"zatypota");
    send("notifications/initialized");
    send("notifications/other");
    const {tools} = await request("tools/list",{_meta:{}});
    assert.equal(tools.length,23);
    assert.ok(tools.find(t => t.name==="upload").description.includes(uploads));
    assert.ok(tools.find(t => t.name==="plugins").annotations.readOnlyHint);
    await request("unknown",{},-32601);
    for (const [name,args] of [["unknown",{}],["open",{browser:"foo"}],["open",{headless:false,headed:false}],["navigate",{url:"file:///tmp"}],
      ["open",{url:"data:text/plain,hi"}],["open",{capture:{}}],["network",{action:"start",types:["bogus"]}],["click",{x:4}],["press",{key:null}]])
      await request("tools/call",{name,arguments:args},-32602);
    await call("plugins");
    await call("jobs",{action:"list"},true);
    await call("network",{action:"show"},true);
    await call("run_plugin",{plugin:"demo",action:"go"},true);
    assert.ok(!existsSync(env.LAUNCH_COUNT));
    for (const id of [1,"1"]) send("tools/call",{name:"tabs"},id);
    const replies = [await next(),await next()];
    assert.deepEqual(new Set(replies.map(r=>r.id)),new Set([1,"1"]));
    for (const r of replies) assert.equal(r.result.isError,false);
    assert.equal(readFileSync(env.LAUNCH_COUNT,"utf8"),"1");
    await call("open");
    assert.match((await call("open",{network:true},true)).text,/restart: true/);
    assert.match((await call("network",{action:"start"},true)).text,/restart: true/);
    for (let i=0;i<2;i++) {
      await call("open",{restart:true});
      assert.deepEqual(JSON.parse(readFileSync(join(data,"launch.json"))).flags,["--from-profile","--extra"]);
    }
    // Cancel after the child spawns but before it connects. The next call must
    // wait for this restart without launching another browser.
    writeFileSync(join(data,"pause"),"");
    send("tools/call",{name:"open",arguments:{restart:true}},2);
    for (let n=0;n<150 && readFileSync(env.LAUNCH_COUNT,"utf8").length<4;n++) await delay(20);
    assert.equal(readFileSync(env.LAUNCH_COUNT,"utf8"),"1111");
    send("notifications/cancelled",{requestId:2});
    await call("tabs");
    assert.equal(readFileSync(env.LAUNCH_COUNT,"utf8"),"1111");
    send("tools/call",{name:"wait",arguments:{text:"never"}},1);
    for (let n=0;n<100 && !existsSync(join(data,"waiting"));n++) await delay(20);
    assert.ok(existsSync(join(data,"waiting")));
    send("ping",{},1);
    assert.equal((await next()).error.code,-32600);
    send("ping",{},"1");
    assert.equal((await next()).id,"1");
    send("notifications/cancelled",{requestId:1});
    await request("ping");
    await call("type",{text:"-",target:null,clear:null,submit:null,tab:null,timeout:null});
    for (const action of ["go","stream"]) {
      const block = await call("run_plugin",{plugin:"demo",action,args:{key:"-"}},action==="stream");
      assert.match(block.text,action==="stream"?/streaming/i:/-/);
    }
    await call("upload",{target:"#file",files:["inside"]});
    for (const file of [executable,"link","../chromium","."])
      assert.ok((await call("upload",{target:"#file",files:[file]},true)).text.includes(uploads));
    await end();
    assert.match(execFileSync(zaty,["tabs"],{env,encoding:"utf8"}),/ready/);
    const other = connect(zaty,env,"--headed","--","--different");
    await other.request("initialize");
    // Running headless profile: --headed MCP startup default must not fail open() or clobber headless on restart.
    await other.call("open");
    assert.match((await other.call("open",{headless:false},true)).text,/already running headless/);
    await other.call("open",{restart:true});
    assert.equal(JSON.parse(readFileSync(join(data,"launch.json"))).headless,true);
    assert.deepEqual(JSON.parse(readFileSync(join(data,"launch.json"))).flags,["--from-profile","--extra"]);
    await other.call("close");
    await other.end();
    console.log("ok    MCP protocol, lazy launch, restart, cancellation, plugins, uploads and EOF");
  } finally {
    try { execFileSync(zaty,["close"],{env,stdio:"ignore"}); } catch {}
    rmSync(dir,{recursive:true,force:true});
  }
}
if (process.argv[1]===import.meta.filename) await test();
