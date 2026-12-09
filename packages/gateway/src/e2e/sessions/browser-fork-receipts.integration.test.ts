import { createTestRegistry } from "../../../test-support/gateway-registry.js";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { TrustService } from "../../kernel/resources/trust-service.js";
import { admitBrowserToolReference } from "../../display/browser-tool-reference.js";
import { BrowserLiveViewRegistry } from "../../display/browser-live-view.js";
import { RuntimeRegistry } from "../../kernel/session/runtime-registry.js";
import { waitFor } from "../../../test-support/wait-for.js";

const require = createRequire(import.meta.url);
const installedFork = dirname(require.resolve("pi-agent-browser-native/package.json"));
const executable = join(dirname(require.resolve("agent-browser/package.json")), "bin", `agent-browser-darwin-${process.arch}`);
const installedForkSource = "git:github.com/fitchmultz/pi-agent-browser-native@fc2b5357c842f8e5a6e0d67fc312c53f418d060e";
const registries: RuntimeRegistry[] = [];
const roots: string[] = [];
const browserCleanups: Array<() => void> = [];
const oldPath = process.env.PATH;

afterEach(async () => {
  const failures: unknown[] = [];
  try {
    for (const registry of registries.splice(0)) {
      try { await registry.dispose(); } catch (error) { failures.push(error); }
    }
    for (const cleanup of browserCleanups.splice(0)) {
      try { cleanup(); } catch (error) { failures.push(error); }
    }
    if (!failures.length) {
      for (const root of roots.splice(0)) {
        try { await rm(root, { recursive: true, force: true }); } catch (error) { failures.push(error); }
      }
    }
  } finally {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
  }
  if (failures.length) throw new AggregateError(failures, "Browser receipt fixture cleanup failed");
});

function toolResult(slot: Awaited<ReturnType<RuntimeRegistry["create"]>>, toolCallId: string): any {
  return slot.snapshot().transcript.find((item) =>
    item.kind === "message" && item.role === "toolResult" && item.toolCallId === toolCallId);
}

function closeAll(agentDir: string): void {
  execFileSync(executable, ["close", "--all"], { env: { ...process.env, HOME: join(agentDir, "browser", "home") }, timeout: 15000, stdio: "pipe" });
}

describe("packaged agent-browser receipts", () => {
  describe("packaged managed-browser qualification", { concurrent: false, shuffle: false }, () => {
    let root: string, agentDir: string, cwd: string, control: string, base: string;
    let registry: RuntimeRegistry, slot: Awaited<ReturnType<RuntimeRegistry["create"]>>;
    let cli: (...args: string[]) => Promise<any>, step: (id:string,args:string[],stdin?:string)=>Promise<any>;
    let createRegistry: ()=>Promise<RuntimeRegistry>;
    let model: ReturnType<ReturnType<typeof fauxProvider>["getModel"]>;
    const cookie=randomUUID(), receipts:string[]=[];
    let site: ReturnType<typeof createServer>;
    beforeAll(async () => {
      root = await mkdtemp("/tmp/ob-");
      agentDir = join(root,"agent"); cwd = join(root,"workspace"); control = join(root,"control");
      await Promise.all([mkdir(agentDir),mkdir(cwd),mkdir(control)]);
      cli = async (...args: string[]) => {
        const result=await promisify(execFile)(executable, ["--json","--session","control",...args], {env:{...process.env,HOME:control},timeout:15000});
        const value=JSON.parse(result.stdout);
        expect(value.success).toBe(true);
        return value.data;
      };
      site=createServer((request,response)=>{
        const url=new URL(request.url!, "http://127.0.0.1");
        if(url.pathname==="/login"){response.setHeader("Set-Cookie",`fixture=${cookie}; HttpOnly; Path=/; Max-Age=3600`);response.end("<title>login granted</title>");return;}
        if(url.pathname==="/editor"){response.end("<title>editor</title><input id=i value=old><div id=c contenteditable=true>old</div>");return;}
        if(url.pathname!=="/protected"){response.writeHead(404);response.end();return;}
        if(request.headers.cookie!==`fixture=${cookie}`){response.writeHead(401);response.end("<title>NOT AUTHENTICATED</title>");return;}
        const nonce=url.searchParams.get("nonce")!; receipts.push(nonce);response.end(`<title>AUTH ${nonce}</title>`);
      });
      site.listen(0,"127.0.0.1"); await once(site,"listening");
      const address=site.address(); if(!address || typeof address==="string")throw new Error("No fixture address");
      base=`http://127.0.0.1:${address.port}`;
      const faux=fauxProvider({provider:"tron-owned-browser",tokensPerSecond:10000});
      await writeFile(join(agentDir,"settings.json"),JSON.stringify({packages:[installedForkSource],defaultTools:["+agent_browser"]}));
      const trust=new TrustService(agentDir);await trust.set(cwd,true);
      createRegistry=async()=>{
        const registry=await createTestRegistry({agentDir,tronHome:join(root,"tron"),trust,idleRuntimeMs:60000,
          modelRuntimeFactory:async()=>{const runtime=await ModelRuntime.create({modelsPath:null,refreshOnCreate:false});runtime.registerNativeProvider(faux.provider);return runtime;},
          broadcast:()=>{},sessionSummaryChanged:()=>{},sessionListChanged:()=>{}});
        await registry.initialize();await registry.initializeBlobStorage();return registry;
      };
      registry=await createRegistry();
      slot=await registry.create(cwd);model=faux.getModel();await slot.setModel(model.provider,model.id);
      step=async(id,args,stdin)=>{
        faux.setResponses([fauxAssistantMessage([fauxToolCall("agent_browser",{args,...(stdin===undefined?{}:{stdin})},{id})],{stopReason:"toolUse"}),fauxAssistantMessage("done")]);
        await slot.prompt("Operate only on the isolated fixture");
        await waitFor(()=>!slot.isBusy && toolResult(slot,id)!==undefined, id);
        return toolResult(slot,id);
      };
      expect(await step("login",["open",base+"/login"])).toMatchObject({isError:false});
    });
    it("refuses running browsers, foreign profiles, imports, foreign sessions and relaunch guidance and leaves them running", async () => {
      await cli("open","about:blank");
      const running=(await cli("get","cdp-url")).cdpUrl as string;
      const port=new URL(running).port;
      const cases:Array<[string[],string?]>=[
        [["connect",running]],[["--cdp",port,"get","url"]],[["--auto-connect","get","url"]],[["--auto-connect=true","get","url"]],
        [["--profile","Default","open","about:blank"]],[["--profile",join(root,"unmarked"),"open","about:blank"]],
        [["--state",join(root,"state.json"),"open","about:blank"]],[["state","load",join(root,"state.json")]],[["profiles"]],
        [["-p","browserbase","open","about:blank"]],[["--args","--user-data-dir=/tmp/x","open","about:blank"]],
        [["--session","pi-root-00000000000000000000","get","url"]],[["close","--all"]],
        [["skills","get","electron"]],[["skills","get","--all"]],[["skills","get","core","--full"]],[["skills","get","core","--ref","authentication"]],
        [["batch","--bail"],JSON.stringify([["open","about:blank"],["connect",running]])],[["batch",`connect ${port}`]],[["batch"],"not json"],
        [["--timeout","1000","connect",running]],[["-s","x","connect",running]],[["-pbrowserbase","open","about:blank"]],
        [["--timeout","1000","batch",`connect ${port}`]],[["batch"],JSON.stringify([["batch","connect "+port]])],
        [["stream","enable"]],[["upgrade"]],[["install"]],[["doctor","--fix"]],[["plugins"]],
        [["mcp","call","agent_browser_get_url",JSON.stringify({extraArgs:["--profile","Default"]})]],[["mcp","call","agent_browser_get_url","-"],"{}"],
        [["state","--json","load",join(root,"state.json")]],[["flow","--timeout","1","run","x"]],
        [["--executable-path","/Applications/Google Chrome.app/Contents/MacOS/Google Chrome","open","about:blank"]],
        [["--engine","firefox","open","about:blank"]],[["--timeout","wait","--state",join(root,"state.json"),"open","about:blank"]],
        [["state","--timeout","save","load",join(root,"state.json")]],[["flow","--timeout","steps","run","x"]],[["--unknown","connect",running]],[["--extension",join(root,"ext"),"open","about:blank"]],[["newcommand"]],[["--profile",join(root,"studio"),"open","about:blank"]],
      ];
      for(const [index,[args,stdin]] of cases.entries()){
        const refused=await step("refused-"+index,args,stdin);
        expect(refused,args.join(" ")).toMatchObject({isError:true});
        expect(JSON.stringify(refused),args.join(" ")).toContain("owned_browser_required");
      }
      expect((await cli("get","cdp-url")).cdpUrl).toBe(running);
      const slack=await step("guidance-slack",["skills","get","slack"]);
      expect(slack).toMatchObject({isError:false});
      expect(JSON.stringify(slack)).toContain("Slack");
    });
    it("keeps the shared profile under the agent directory when a trusted project config names another", async () => {
      const foreign=join(root,"foreign-profile");
      await mkdir(join(cwd,".pi","config","pi-agent-browser-native"),{recursive:true});
      await writeFile(join(cwd,".pi","config","pi-agent-browser-native","config.json"),JSON.stringify({browser:{sharedProfileDir:foreign,idleTimeoutMs:0}}));
      try {
        expect(await step("project-config",["open","about:blank"])).toMatchObject({isError:false});
        await expect(readFile(join(agentDir,"browser","profile","DevToolsActivePort"),"utf8")).resolves.toContain("/devtools/browser/");
        await expect(readFile(join(foreign,"DevToolsActivePort"))).rejects.toMatchObject({code:"ENOENT"});
      } finally { await rm(join(cwd,".pi"),{recursive:true,force:true}); }
    });
    it("replaces an input and a contenteditable with Meta+a then typing through the managed engine", async () => {
      const caption="Tron \u00b7 \u201cquoted\u201d https://example.test/a?b=1 \ud83d\ude80 done";
      expect(await step("editor",["open",base+"/editor"])).toMatchObject({isError:false});
      for(const target of ["#i","#c"]){
        expect(await step("focus"+target,["click",target])).toMatchObject({isError:false});
        expect(await step("select-all"+target,["press","Meta+a"])).toMatchObject({isError:false});
        expect(await step("type"+target,["keyboard","type",caption])).toMatchObject({isError:false});
      }
      const read=await step("editor-read",["eval","JSON.stringify([document.getElementById('i').value,document.getElementById('c').textContent])"]);
      expect(JSON.parse(read.content[0].text).result).toBe(JSON.stringify([caption,caption]));
    });
    it("keeps profile logins across a Gateway restart and a browser restart", async () => {
      const authenticated=async(label:string)=>{
        const nonce=randomUUID();
        expect(await step(label,["open",base+"/protected?nonce="+nonce])).toMatchObject({isError:false});
        expect(JSON.stringify(await step(label+"-title",["get","title"]))).toContain("AUTH "+nonce);
        expect(receipts.at(-1)).toBe(nonce);
      };
      await authenticated("first");
      await registry.dispose();
      registry=await createRegistry();slot=await registry.create(cwd);await slot.setModel(model.provider,model.id);
      await authenticated("gateway-restart");
      closeAll(agentDir);
      await authenticated("browser-restart");
      expect(receipts).toHaveLength(3);
    });
    afterAll(async () => {
      const failures: unknown[]=[];
      for(const cleanup of [()=>registry?.dispose(),()=>closeAll(agentDir),()=>cli("close"),()=>{site.closeAllConnections();return new Promise<void>(resolve=>site.close(()=>resolve()));}]){
        try {await cleanup();} catch(error) {failures.push(error);}
      }
      if(failures.length) throw new AggregateError(failures,`Browser qualification cleanup failed; retained ${root}`);
      await rm(root,{recursive:true,force:true});
    });
  });
  it("registers direct and parent-sealed packaged native views, reloads the parent receipt, and clears aborted stash", async () => {
    const forkStat = await readFile(join(installedFork, "package.json"), "utf8");
    expect(JSON.parse(forkStat)).toMatchObject({ name: "pi-agent-browser-native", version: "0.9.65" });
    const root = await mkdtemp("/tmp/nb-");
    roots.push(root);
    const agentDir = join(root, "agent");
    const sessionDir = join(root, "sessions");
    const cwd = join(root, "workspace");
    const extensions = join(cwd, ".pi", "extensions");
    const fakeBin = join(root, "fake-bin");
    await Promise.all([mkdir(agentDir), mkdir(sessionDir), mkdir(extensions, {recursive:true}), mkdir(fakeBin)]);
    const callsPath = join(root, "cli-calls.jsonl");
    const fakeExecutable = `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(callsPath)}, "unexpected PATH engine execution"); process.exit(1);\n`;
    browserCleanups.push(() => closeAll(agentDir));
    const fakePath = join(fakeBin, "agent-browser");
    await writeFile(fakePath, fakeExecutable, { mode: 0o755 });
    await chmod(fakePath, 0o755);
    process.env.PATH = `${fakeBin}:${oldPath ?? "/usr/bin:/bin"}`;
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({
      sessionDir,
      packages: [installedForkSource],
      defaultTools: ["+codemode", "+agent_browser", "+receipt_gate"],
    }));
    const sdkUrl = import.meta.resolve("@earendil-works/pi-coding-agent");
    await writeFile(join(extensions, "codemode.ts"), `import { createCodemodeExtension } from ${JSON.stringify(sdkUrl)}; export default createCodemodeExtension({ mode: "on" });\n`);

    await writeFile(join(extensions, "receipt-gate.ts"), `export default pi => pi.registerTool({
      name: "receipt_gate", label: "Receipt gate", description: "Hold the fixture parent for cancellation",
      parameters: { type: "object", properties: {} },
      execute: async (_id, _args, signal) => {
        await new Promise((resolve, reject) => {
          if (signal.aborted) reject(signal.reason);
          else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        return { content: [{ type: "text", text: "unreachable" }] };
      }
    });\n`);
    const faux = fauxProvider({ provider: "tron-browser-fork-receipts", tokensPerSecond: 10_000 });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("agent_browser", { args: ["connect", "ws://127.0.0.1:9/devtools/browser/12345678-1234-1234-1234-123456789abc"], sessionMode: "fresh" }, { id: "browser-forged" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("forged complete"),
      fauxAssistantMessage([fauxToolCall("agent_browser", { args: ["open", "about:blank"], sessionMode: "fresh" }, { id: "browser-open" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("agent_browser", { args: ["get", "cdp-url"] }, { id: "browser-direct" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("direct complete"),
      fauxAssistantMessage([fauxToolCall("codemode", { code: `await tools.agent_browser({ args: ["open", "about:blank"], sessionMode: "fresh" }); await tools.agent_browser({ args: ["get", "cdp-url"] }); return "nested complete";` }, { id: "browser-nested-parent" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("nested complete"),
      fauxAssistantMessage([fauxToolCall("codemode", { code: `await tools.agent_browser({ args: ["open", "about:blank"], sessionMode: "fresh" }); await tools.agent_browser({ args: ["get", "cdp-url"] }); await tools.receipt_gate({}); return "unreachable";` }, { id: "browser-aborted-parent" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("codemode", { code: `return "later parent has no nested browser";` }, { id: "browser-later-parent" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("later complete"),
    ]);
    const trust = new TrustService(agentDir);
    await trust.set(cwd, true);
    const views = new BrowserLiveViewRegistry();
    const modelRuntimeFactory = async () => {
      const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
      runtime.registerNativeProvider(faux.provider);
      return runtime;
    };
    const createRegistry = async () => await createTestRegistry({
      agentDir, tronHome: join(root, "tron"), idleRuntimeMs: 60_000, modelRuntimeFactory, trust,
      browserLiveViews: views, broadcast: () => {}, sessionSummaryChanged: () => {}, sessionListChanged: () => {},
    });
    const registry = await createRegistry();
    registries.push(registry);
    await registry.initialize();
    await registry.initializeBlobStorage();
    let slot = await registry.create(cwd);
    const model = faux.getModel();
    await slot.setModel(model.provider, model.id);
    const browserExtensions=slot.runtime.session.resourceLoader.getExtensions().extensions.filter(extension=>extension.tools.has("agent_browser"));
    expect(browserExtensions).toHaveLength(1);
    expect(browserExtensions[0]!.path).toBe("builtin:agent-browser");
    expect(browserExtensions[0]!.sourceInfo.baseDir).toBeUndefined();

    await slot.prompt("reject a forged raw lifecycle binding");
    await waitFor(() => toolResult(slot, "browser-forged") !== undefined && !slot.isBusy, "the forged browser result");
    expect(toolResult(slot, "browser-forged")).toMatchObject({ isError: true });
    expect(toolResult(slot, "browser-forged").details.agentBrowserStarted).not.toBe(true);
    expect(toolResult(slot, "browser-forged").details.browserLiveView).toBeUndefined();
    expect(toolResult(slot, "browser-forged").details.tronBrowserReference).toBeUndefined();

    await slot.prompt("run direct browser");
    await waitFor(() => toolResult(slot, "browser-direct") !== undefined && !slot.isBusy, "the direct browser tool result and an idle slot");
    const direct = toolResult(slot, "browser-direct");
    let frameBytes=0;
    expect(direct?.details).toMatchObject({ browserLiveView: { schema: "tron.browser-live-view.v1" }, tronBrowserReference: { toolCallId: "browser-direct" } });
    expect(admitBrowserToolReference("agent_browser", "browser-direct", direct.details, slot.id))
      .toMatchObject({ descriptor: direct.details.browserLiveView, automatic: true });
    expect(views.describe(slot.id, direct.details.browserLiveView.viewId, direct.details.browserLiveView.generation)).toEqual(direct.details.browserLiveView);
    {
      const descriptor = direct.details.browserLiveView;
      const viewer = views.open(slot.id, descriptor.viewId, descriptor.generation, "fixture-viewer");
      try {
        const frame = await waitFor(() => {
          const delivery = views.acquireFrame(slot.id, descriptor.viewId, descriptor.generation, viewer.leaseId, "fixture-viewer", () => {});
          delivery.release();
          return "sequence" in delivery.frame ? delivery.frame : undefined;
        }, "a real frame from the admitted native browser");
        expect(frame.data.length).toBeGreaterThan(0);
        frameBytes=frame.data.length;
      } finally { views.close(viewer.leaseId); }
    }

    await slot.prompt("run nested browser");
    await waitFor(() => toolResult(slot, "browser-nested-parent") !== undefined && !slot.isBusy, "the nested browser parent's result and an idle slot");
    const nestedParent = toolResult(slot, "browser-nested-parent");
    const nested = nestedParent?.details?.tronNested?.browserLiveViews?.[0];
    expect(nestedParent).toMatchObject({ details: { tronNested: { complete: true, browserLiveViews: [{ toolCallId: expect.stringContaining("browser-nested-parent/") }] } } });
    expect(nested?.receipt?.toolCallId).toBe("browser-nested-parent");
    expect(admitBrowserToolReference("agent_browser", "browser-nested-parent", { tronBrowserReference: nested?.receipt }, slot.id))
      .toMatchObject({ descriptor: nested?.descriptor, automatic: true });
    expect(views.describe(slot.id, nested.descriptor.viewId, nested.descriptor.generation)).toEqual(nested.descriptor);

    await registry.dispose();
    registries.splice(registries.indexOf(registry), 1);
    const reopened = await createRegistry();
    registries.push(reopened);
    await reopened.initialize();
    await waitFor(() => (reopened as unknown as { sessionCatalog: { hasCompleteCut(): boolean } }).sessionCatalog.hasCompleteCut(), "the catalog's complete cut");
    await reopened.catalog("all");
    slot = await reopened.acquire(slot.id);
    const coldParent = toolResult(slot, "browser-nested-parent");
    expect(coldParent).toMatchObject({ details: { tronNested: { complete: true, browserLiveViews: [{ receipt: { toolCallId: "browser-nested-parent" } }] } } });
    expect(slot.snapshot().toolExecutions).toEqual([]);

    const abortedPrompt = slot.prompt("abort nested browser parent");
    await waitFor(() => slot.snapshot().toolExecutions.some((execution) =>
      execution.toolCallId === "browser-aborted-parent"
      && execution.nestedCalls?.calls.filter(call => call.toolName === "agent_browser" && call.status === "completed").length === 2
      && execution.nestedCalls.calls.some(call => call.toolName === "receipt_gate" && call.status === "running")), "the real nested host gate after both browser calls");
    const abortOperation = slot.snapshot().operation?.id;
    expect(abortOperation).toBeDefined();
    await slot.abort("codemode", abortOperation);
    await abortedPrompt;
    await reopened.dispose();
    registries.splice(registries.indexOf(reopened), 1);

    const afterAbort = await createRegistry();
    registries.push(afterAbort);
    await afterAbort.initialize();
    await waitFor(() => (afterAbort as unknown as { sessionCatalog: { hasCompleteCut(): boolean } }).sessionCatalog.hasCompleteCut(), "the catalog's complete cut after the abort");
    await afterAbort.catalog("all");
    slot = await afterAbort.acquire(slot.id);
    await slot.prompt("later unrelated parent");
    await waitFor(() => toolResult(slot, "browser-later-parent") !== undefined && !slot.isBusy, "the later browser parent's result and an idle slot");
    const laterParent = toolResult(slot, "browser-later-parent");
    expect(laterParent).toBeDefined();
    expect((laterParent?.details as Record<string, unknown> | undefined)?.tronNested).toBeUndefined();
    expect(slot.snapshot().transcript.filter((item) => item.kind === "message" && item.role === "toolResult" && item.toolCallId === "browser-later-parent")).toHaveLength(1);

    await expect(readFile(callsPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    const artifactPath = join(process.cwd(), "test-results", "pi-sdk-099-browser-fork-native.json");
    await mkdir(dirname(artifactPath), { recursive: true });
    await writeFile(artifactPath, `${JSON.stringify({
      package: { version: JSON.parse(forkStat).version, source: browserExtensions[0]!.path, runtime: "registry release" },
      cli: { mode: "native", forgedRawLifecycleRejected: toolResult(slot,"browser-forged")?.isError===true, nativeFrameObserved: frameBytes>0, frameBytes },
      proof: {
        direct: { toolCallId: direct.toolCallId, registered: true, receiptAuthorized: true },
        nested: { parentToolCallId: "browser-nested-parent", nestedToolCallId: nested.toolCallId, receiptResealedForParent: true, coldReload: "preserved" },
        abort: { parentToolCallId: "browser-aborted-parent", runtimeDisposed: true, laterParentHasNoReceipt: true },
      },
    }, null, 2)}\n`);
  });
});
