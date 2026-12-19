/**
 * The inspector's page (#1613): one input for an execution id, and its timeline as the server-sent events arrive — step
 * transitions, tool calls, the streamed text (a retraction clears it) — with no framework and no request but its own server's.
 */
export const inspectorPage = (token: string): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AGBoss live timeline</title>
<style>
body{font:14px/1.5 system-ui,sans-serif;margin:0;padding:16px;max-width:960px;margin-inline:auto}
form{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:16px}
input,button{font:inherit;padding:6px 10px}
li{list-style:none;padding:2px 0;border-bottom:1px solid #8884}
ul{padding:0;margin:0}
.text{white-space:pre-wrap;font-family:ui-monospace,monospace}
.muted{opacity:.6}
</style></head><body>
<h1>Live timeline</h1>
<form id="f"><input id="id" placeholder="execution id" required>
<input id="tenant" placeholder="tenant (default)"><button>Follow</button></form>
<p id="state" class="muted">Name an execution to follow.</p>
<div id="text" class="text"></div>
<ul id="events"></ul>
<script>
const token = ${JSON.stringify(token)};
const events = document.getElementById("events");
const text = document.getElementById("text");
const state = document.getElementById("state");
let source;
function add(line){const li=document.createElement("li");li.textContent=line;events.append(li);}
document.getElementById("f").addEventListener("submit",(submit)=>{
  submit.preventDefault();
  if(source)source.close();
  events.replaceChildren();text.textContent="";
  const id=document.getElementById("id").value.trim();
  const tenant=document.getElementById("tenant").value.trim();
  const query=new URLSearchParams({token});
  if(tenant)query.set("tenantId",tenant);
  source=new EventSource("/api/executions/"+encodeURIComponent(id)+"/stream?"+query);
  state.textContent="Following "+id+"…";
  const kinds=["execution-started","step-started","step-ended","tool-call","tool-ended","execution-paused","execution-resumed","execution-ended","lease-takeover","step-handed-over","execution-steered","cursor-expired","discarded","text-delta"];
  for(const kind of kinds)source.addEventListener(kind,(message)=>{
    const event=JSON.parse(message.data).event;
    if(kind==="text-delta")text.textContent+=event.delta;
    else if(kind==="discarded"||kind==="cursor-expired"){text.textContent="";add(kind);}
    else add(kind+(event.tool?" "+event.tool:"")+(event.status?" "+event.status:""));
    if(kind==="execution-ended"){state.textContent="Ended: "+event.status;source.close();}
  });
  source.addEventListener("error",()=>{state.textContent="Disconnected or refused; the page reconnects from the last event.";});
});
</script></body></html>`;
