// Exercise the two real binaries using a controlled native messaging peer.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { endianness, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { once } from "node:events";

const cli = process.env.ZATY || resolve("target/debug/zaty");
const server = join(dirname(cli), "zaty-server");
const base = mkdtempSync(join(tmpdir(), "zaty-native-"));
const dir = join(base, "zatypota/profiles/test");
const plugins = join(base, "zatypota/plugins");
mkdirSync(plugins, {recursive: true});
mkdirSync(join(dir, "extension/plugins"), {recursive: true});
writeFileSync(join(plugins, "demo.js"), "// @action go\n// @arg key\n");
const token = randomBytes(32).toString("hex");
writeFileSync(join(dir, "token"), token, {mode: 0o600});
const listener = createServer().listen(0, "127.0.0.1");
await once(listener, "listening");
const {port} = listener.address();
listener.close();
await once(listener, "close");
writeFileSync(join(dir, "launch.json"), JSON.stringify({
  port, plugins, network: false, flags: [], browser: "test", user_data_dir: dir, headless: true,
}));
const env = {...process.env, ZATY_PROFILE_DIR: dir, XDG_CONFIG_HOME: base,
  XDG_DATA_HOME: base, ZATY_PROFILE: "test"};
delete env.ZATY_TAB;
const child = spawn(server, [], {env, stdio: ["pipe", "pipe", "inherit"]});
const timer = setTimeout(() => child.kill(), 15000);
function post(obj) {
  const msg = Buffer.from(JSON.stringify(obj));
  const size = Buffer.alloc(4);
  size["writeUInt32" + endianness()](msg.length);
  child.stdin.write(Buffer.concat([size, msg]));
}
async function* messages() {
  let buf = Buffer.alloc(0);
  for await (const chunk of child.stdout) {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf["readUInt32" + endianness()]();
      assert.ok(len <= 1024 * 1024);
      if (buf.length < len + 4) break;
      yield JSON.parse(buf.subarray(4, len + 4));
      buf = buf.subarray(len + 4);
    }
  }
}
const it = messages();
async function next() {
  const {done, value} = await it.next();
  assert.ok(!done, "native host exited");
  return value;
}
const url = "http://127.0.0.1:" + port;
const headers = {authorization: "Bearer " + token};
const run = (...args) => promisify(execFile)(cli, args, {env, timeout: 10000});
const request = (path, body, signal) => fetch(url + path, {
  method: body ? "POST" : "GET", body: JSON.stringify(body), headers, signal,
});
const reply = (id, value) => post({id, type: "application/json", body: JSON.stringify(value), status: 200});
try {
  assert.deepEqual(await next(), {listening: port});
  assert.equal((await fetch(url)).status, 401);
  for (const h of [{origin:"https://example.org"}, {"sec-fetch-site":"cross-site"}])
    await assert.rejects(fetch(url, {headers: {...headers, ...h}}));
  assert.equal((await request("/tabs?timeout=0")).status, 400);
  assert.equal((await request("/tabs/current/click", {x:2})).status, 400);
  assert.equal((await request("/tabs", {url:"nope"})).status, 400);
  assert.equal((await request("/tabs", {url:"x".repeat(950*1024)})).status, 413);
  assert.equal((await request("/plugins/demo/go", {})).status, 400);
  assert.equal((await request("/tabs/current/eval", {expression:2})).status, 400);
  for (const [path, body] of [
    ["/tabs/current/navigate", {to:"up"}],
    ["/tabs/current/click", {target:"a", button:"middle"}],
    ["/tabs/current/eval", {expression:"1", world:"other"}],
    ["/tabs/current/screenshot?format=gif"],
  ]) assert.equal((await request(path, body)).status, 400, path);
  // Every browser operation in the published spec must reach the right
  // native command. A local response here would also catch route drift.
  const spec = JSON.parse(readFileSync(new URL("../openapi.json", import.meta.url)));
  const samples = {
    open_tab:{url:"about:blank"}, navigate:{to:"reload"}, answer:{accept:false},
    click:{target:"#a"}, hover:{x:2,y:3}, type_text:{text:"text"}, press:{key:"A"},
    select:{target:"select",option:"yes"}, upload:{target:"#file",files:["/tmp/example"]},
    scroll:{dy:1}, wait:{selector:"#loading"}, eval:{expression:"1"}, start_network:{},
    run_plugin:{key:"x"},
  };
  const names = {open_tab:"open",use_tab:"use",type_text:"type",start_network:"start",
    stop_network:"stop",run_plugin:"run"};
  for (const [path, operations] of Object.entries(spec.paths)) {
    for (const [method, spec] of Object.entries(operations)) {
      const op = spec.operationId;
      if (path.startsWith("/jobs")) {
        assert.equal(spec.parameters.some(p => p.name === "timeout"), op === "submit_job");
        continue;
      }
      if (op === "status" || op === "plugins") continue;
      const target = path.replace("{tab}","current").replace("{plugin}","demo").replace("{action}","go");
      const response = fetch(url + target, {headers,method:method.toUpperCase(),body:JSON.stringify(samples[op])});
      const message = await Promise.race([next(), response.then(() => assert.fail(op + " did not reach the extension"))]);
      assert.equal(message.command.op,names[op] ?? op);
      reply(message.id,{ok:true});
      assert.equal((await response).status,200);
    }
  }
  for (const [args, op, target] of [
    [["open", "test", "localhost:3000/app", "--headless"], "open", "http://localhost:3000/app"],
    [["goto", "[::1]:8080", "--tab", "9"], "navigate", "http://[::1]:8080"],
    [["goto", "example.org/a:b", "--new"], "open", "https://example.org/a:b"],
  ]) {
    const command = run(...args);
    const message = await next();
    assert.equal(message.command.op, op);
    assert.equal(message.command.args.url, target);
    reply(message.id, {id:9, title:"test", url:target, current:true});
    await command;
  }
  const submission = {kind:"eval", expression:"sensitive()"};
  assert.equal((await fetch(url + "/jobs")).status, 401);
  assert.equal((await request("/jobs/missing")).status, 404);
  assert.equal((await request("/jobs?timeout=0", submission)).status, 400);
  assert.equal((await request("/jobs", {...submission, command:{op:"tabs"}})).status, 400);
  assert.equal((await request("/jobs", {kind:"plugin",plugin:"demo",action:"go"})).status, 400);
  const job = (await run("eval", "--background", "--main", "--tab", "9", submission.expression)).stdout.trim();
  assert.match(job, /^[a-f0-9]{64}$/);
  const workJob = await next();
  assert.equal(workJob.timeout, null);
  assert.equal(workJob.background, true);
  assert.equal(workJob.tab, "9");
  assert.equal(workJob.command.args.world, "main");
  const path = "/jobs/" + job;
  assert.equal((await request(path + "/result")).status, 409);
  const follow = await request(path + "/follow");
  assert.equal(follow.headers.get("content-type"), "application/x-ndjson");
  await assert.rejects(run("jobs", "wait", job, "--timeout", "30"), {code:124});
  post({id:workJob.id, progress:{tabId:9,running:false}});
  post({id:workJob.id, progress:{tabId:9,running:true}});
  reply(workJob.id, null);
  const history = (await follow.text()).trim().split("\n").map(line => JSON.parse(line).job);
  assert.deepEqual(history.map(j => j.state), ["pending","pending","running","succeeded"]);
  assert.equal(history[1].tab_id, 9);
  assert.equal(JSON.parse((await run("jobs","wait",job)).stdout).state,"succeeded");
  assert.equal((await run("jobs","result",job)).stdout,"null\n");
  assert.deepEqual(JSON.parse((await run("jobs","cancel",job)).stdout),history.at(-1));
  env.ZATY_TAB = "42";
  const plug = (await run("run","--background","demo","go","key=hidden","--timeout","400")).stdout.trim();
  delete env.ZATY_TAB;
  const native = await next();
  assert.equal(native.timeout, 400);
  assert.equal(native.command.args.logs, false);
  assert.equal(native.command.args.current, "42");
  assert.equal(native.command.args.tab, undefined);
  const failure = {status:504,error:"private reason"};
  post({id:native.id,status:504,type:"application/json",body:JSON.stringify(failure)});
  const line = (await run("jobs","follow",plug)).stdout;
  assert.equal(JSON.parse(line).job.error_status,504);
  assert.doesNotMatch(line,/private/);
  assert.deepEqual(JSON.parse((await run("jobs","show",plug)).stdout).error, failure);
  await assert.rejects(run("jobs","result",plug), {code:124,stderr:"error: private reason\n"});
  const list = (await run("jobs")).stdout;
  assert.doesNotMatch(list,/sensitive|hidden|private/);
  assert.equal(JSON.parse(list)[1].label,"demo/go");
  const active = [];
  for (let i = 0; i < 16; i++) {
    const accepted = await (await request("/jobs", submission)).json();
    active.push([accepted.id, (await next()).id]);
  }
  assert.equal((await request("/jobs", submission)).status,429);
  await assert.rejects(run("eval","--background","1"),{code:1,stderr:"error: too many active jobs\n"});
  for (const [id, call] of active) {
    const target = "/jobs/" + id;
    const cancelled = await (await request(target + "/cancel", {})).json();
    assert.equal(cancelled.state,"cancelled");
    assert.deepEqual(await next(), {id:call,cancel:true});
    reply(call, "late");
    assert.deepEqual(await (await request(target + "/cancel", {})).json(), cancelled);
    assert.equal((await request(target + "/result")).status,409);
  }
  const tabs = run("tabs");
  const first = await next();
  assert.deepEqual(first.command, {op:"tabs"});
  reply(first.id, [{id:9, title:"hello", url:"about:blank", current:true}]);
  assert.equal((await tabs).stdout, "* 9  hello  about:blank\n");
  // Exercise typed CLI arguments all the way through the generated client.
  for (const [argv, op, args] of [
    [["back"], "navigate", {to:"back"}],
    [["click", "-5", "10", "--double", "--right"], "click", {x:-5, y:10, count:2, button:"right"}],
    [["hover", "e3"], "hover", {target:"e3"}],
    [["scroll", "-120"], "scroll", {dy:-120}],
    [["fill", "#q", "term", "--submit"], "type", {target:"#q", text:"term", clear:true, submit:true, secret:false}],
    [["wait", "--selector", "#spinner", "--gone"], "wait", {selector:"#spinner", gone:true}],
    [["dialog", "accept", "yes"], "answer", {accept:true, text:"yes"}],
  ]) {
    const command = run(...argv);
    const message = await next();
    assert.equal(message.command.op, op);
    assert.deepEqual(message.command.args, args);
    reply(message.id, {id:9, title:"test", url:"about:blank"});
    await command;
  }
  const image = join(base, "test.jpg");
  const save = run("screenshot", image);
  const screenshot = await next();
  assert.deepEqual(screenshot.command, {op:"screenshot",args:{format:"jpeg"}});
  post({id:screenshot.id, status:200, type:"image/jpeg", base64:true, body:"AP8="});
  await save;
  assert.deepEqual(readFileSync(image), Buffer.from([0,255]));
  const show = run("network", "show", "--after", "0");
  const listing = await next();
  assert.equal(listing.command.args.after, 0);
  reply(listing.id, {missing:0, entries:[
    {id:1,type:"fetch",method:"GET",status:200,url:"http://localhost/",size:2,preview:"{}"},
    {id:2,type:"websocket",direction:"sent",url:"ws://localhost/",size:1,binary:true},
  ]});
  assert.equal((await show).stdout, "1  fetch  GET 200  http://localhost/  2 B  {}\n2  websocket  sent  ws://localhost/  1 B  (binary)\n");
  const readBody = run("network", "show", "1");
  const entry = await next();
  assert.equal(entry.command.args.id, 1);
  reply(entry.id, {id:1,body:"{}"});
  assert.equal((await readBody).stdout, "{}\n");
  // The generated client must decode overload errors as ApiError.
  const busy = run("tabs").then(() => assert.fail("expected overload"), e => e);
  const blocked = await next();
  post({id:blocked.id,status:503,type:"application/json",body:'{"status":503,"error":"too many active browser requests"}'});
  const error = await busy;
  assert.equal(error.code, 1);
  assert.equal(error.stderr, "error: too many active browser requests\n");
  const slow = run("eval", "work()", "--main", "--tab", "9", "--timeout", "1234");
  const a = await next();
  assert.equal(a.tab, "9");
  assert.equal(a.timeout, 1234);
  assert.deepEqual(a.command, {op:"eval",args:{expression:"work()",world:"main"}});
  const read = run("find", "é & ?");
  const b = await next();
  assert.equal(b.command.args.find, "é & ?");
  post({id:b.id,status:200,type:"text/plain",body:"found"});
  assert.equal((await read).stdout, "found\n");
  reply(a.id, "done");
  assert.equal((await slow).stdout, '"done"\n');
  const abort = new AbortController();
  const wait = request("/tabs/current/eval", {expression:"pending()"}, abort.signal);
  const pending = await next();
  abort.abort();
  await assert.rejects(wait);
  assert.deepEqual(await next(), {id:pending.id,cancel:true});
  const logs = run("run","demo","go","key=abc");
  const call = await next();
  const id = call.id;
  assert.equal(call.command.args.logs, true);
  const part = (body,more) => post({id,status:200,type:"application/x-ndjson",body,more});
  part("",true);
  for (const chunk of ['{"log":"hello"}\n\n{"val','ue":"🕷"}\n']) {
    assert.deepEqual(await next(), {id,next:true});
    part(chunk,true);
  }
  assert.deepEqual(await next(), {id,next:true});
  part("",false);
  assert.deepEqual(await logs, {stdout:'"🕷"\n',stderr:"hello\n"});
  const failed = run("eval", "1").then(() => assert.fail("expected timeout"), e => e);
  const timeout = await next();
  post({id:timeout.id,status:504,type:"application/json",body:'{"status":504,"error":"timed out"}'});
  assert.equal((await failed).code,124);
  // Closing stdout must not silently cancel a non-streaming browser action.
  const action = spawn(cli, ["eval", "pending()"], {env});
  const exited = once(action, "exit");
  const work = await next();
  assert.equal(work.command.op, "eval");
  action.stdout.destroy();
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(action.exitCode, null);
  post({id:work.id,status:504,type:"application/json",body:'{"status":504,"error":"timed out"}'});
  assert.equal((await exited)[0], 124);
  const stream = spawn(cli, ["run","demo","go","key=abc"],{env});
  const sub = await next();
  const send = body => post({id:sub.id,status:200,type:"application/x-ndjson",body,more:true});
  send("");
  await next();
  send('{"value":1}\n');
  await next();
  stream.stdout.destroy();
  assert.deepEqual(await next(), {id:sub.id,cancel:true});
  // EOF on the native port must also stop a host with an open HTTP request.
  const pendingAtEof = request("/tabs").catch(() => {});
  assert.equal((await next()).command.op, "tabs");
  const stopped = once(child, "exit");
  child.stdin.end();
  assert.deepEqual(await stopped, [0, null]);
  await pendingAtEof;
  console.log("ok    native frames, auth, validation, SDK, CLI, concurrency, cancellation and shutdown");
} finally {
  clearTimeout(timer);
  child.stdin.end();
  child.kill();
  rmSync(base,{recursive:true,force:true});
}
