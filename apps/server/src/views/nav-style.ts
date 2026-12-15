export const navStyle = `
:root {
  color-scheme: light dark;
  --accent: #4f6ef7;
  --bg: light-dark(#f4f6fa,#101521);
  --card: light-dark(white,#1b2232);
  --text: light-dark(#1b2942,#eef3ff);
  --muted: light-dark(#637089,#a7b4cc);
  --border: light-dark(#e6ebf3,#2d384e);
  --ink: color-mix(in srgb,var(--accent) 68%,light-dark(#162341,white));
  --wash: color-mix(in srgb,var(--accent) 11%,var(--card));
  --shadow: 0 2px 4px #19294a05,0 5px 18px #182c5406;
}
[data-theme=light]{color-scheme:light}
[data-theme=dark]{color-scheme:dark}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}
button,input,select{font:inherit;color:inherit;background:none;border:0;min-width:0}
button,select{cursor:pointer}
a{color:inherit;text-decoration:none}
:focus-visible{outline:3px solid var(--accent);outline-offset:3px}
header{background:var(--card);position:sticky;top:0;z-index:4;box-shadow:var(--shadow)}
.bar,.layout{max-width:1600px;margin:auto;padding:0 clamp(16px,3vw,54px)}
.bar,.brand,.tools,.heading,.card,.anchors a,form,.switches{display:flex;align-items:center;gap:12px}
.bar{height:66px;justify-content:space-between}
.brand{min-width:0;font-size:19px;font-weight:740;letter-spacing:.02em}
.brand svg,.anchors svg,.tools,.favicon,.count{flex:none}
.brand span,.label,.anchors span,.tiles .card>span:last-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tools{color:var(--muted);font-size:13px}
.tools button{height:36px;width:36px;border-radius:50%;background:var(--bg);font-size:17px}
.tools button:hover,.anchors a:hover{color:var(--ink);background:var(--wash)}
.stats{margin-right:10px}
.layout{margin-top:22px;display:flex;gap:24px;align-items:flex-start}
.content{flex:1;min-width:0}
.anchors{width:clamp(184px,15vw,228px);position:sticky;top:88px;max-height:calc(100dvh - 108px);overflow:auto;scrollbar-width:thin;background:var(--card);border-radius:18px;padding:14px 12px;box-shadow:var(--shadow)}
.anchors b{display:block;padding:5px 14px 12px;color:var(--muted);font-size:12px;letter-spacing:.12em}
.anchors a{padding:12px;border-radius:10px;gap:10px;margin:2px 0}
.anchors .on{color:var(--ink);background:var(--wash);font-weight:650}
.anchors small{margin-left:auto;color:var(--muted);font-variant-numeric:tabular-nums}
.hero{container-type:inline-size;position:relative;isolation:isolate;border-radius:20px;overflow:hidden;min-height:clamp(214px,19vw,300px);display:grid;place-content:center;grid-template-columns:min(660px,74%);padding-bottom:16px;background:#759bcd}
.landscape{position:absolute;inset:0;width:100%;height:100%;z-index:-1}
@container(max-width:460px){.landscape .orb{transform:translate(-140px,-55px)}.landscape .birds{transform:translate(176px,-9px)}}
.switches{justify-content:center;gap:4px;margin-bottom:14px}
.switches button{padding:5px 16px;border-radius:24px;font-weight:600;color:light-dark(#1c3053,#fff)}
.switches button:hover,.switches [aria-pressed=true]{background:var(--card);color:var(--ink);box-shadow:var(--shadow)}
form{padding:6px 6px 6px 20px;background:var(--card);border-radius:16px;box-shadow:0 9px 36px #14234830;color:var(--muted)}
form:focus-within{box-shadow:0 0 0 3px #ffffff85,0 12px 30px #20345d40}
form>svg{font-size:18px}
#navsearch input{flex:1;font-size:16px;color:var(--text);outline:none!important}
#navsearch input::placeholder{color:var(--muted)}
form select{max-width:25%;font-size:13px}
form option{background:var(--card)}
form button,.box button{color:#fff;background:color-mix(in srgb,var(--accent) 80%,#182453);height:44px;padding:0 24px;border-radius:12px;font-weight:600}
form button:hover{filter:brightness(.9)}
kbd{font:13px monospace;border-radius:6px;background:var(--bg);padding:2px 7px}
#greeting{text-align:center;font-size:20px;color:light-dark(#182e50,white);margin-bottom:10px}
#greeting small{font-size:14px;margin-left:10px}
.group{scroll-margin-top:86px;margin-top:26px}
.heading{gap:9px;margin-bottom:13px}
.heading svg{color:var(--ink);font-size:18px;flex:none}
h2{font-size:18px;margin:0;overflow-wrap:anywhere;letter-spacing:.01em}
.count{font-size:12px;color:var(--muted);background:var(--card);padding:1px 9px;border-radius:20px}
.grid,.tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:14px}
.card{background:var(--card);box-shadow:var(--shadow);border-radius:15px;padding:16px 14px;min-width:0;transition:transform .18s,box-shadow .18s}
.card:hover,.card:focus-visible{box-shadow:0 7px 22px #112f601a;transform:translateY(-3px);color:var(--ink)}
.favicon{display:grid;place-items:center;position:relative;width:40px;height:40px;border-radius:12px;color:light-dark(hsl(var(--h) 58% 38%),hsl(var(--h) 75% 79%));background:light-dark(hsl(var(--h) 72% 95%),hsl(var(--h) 32% 26%));font:bold 19px system-ui}
.favicon::before{content:attr(data-letter)}
.favicon img{position:absolute;width:100%;height:100%;object-fit:contain;background:var(--card);border-radius:10px;padding:3px}
.meta{min-width:0;display:grid;gap:4px}
.label{font-size:15px;font-weight:640}
.desc{color:var(--muted);font-size:12px;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.dim{-webkit-line-clamp:1}
.tiles{grid-template-columns:repeat(8,minmax(0,1fr));gap:10px}
.tiles .card{display:grid;justify-items:center;padding:13px 6px;gap:7px;font-size:13px;font-weight:530}
.tiles .card>span{max-width:100%}
.wide{grid-template-columns:repeat(auto-fill,minmax(138px,1fr))}
.list{list-style:none;padding:0;margin:0;background:var(--card);border-radius:16px;box-shadow:var(--shadow)}
.list li:not(:last-child){border-bottom:1px solid var(--border)}
.list .card{padding:12px 16px;box-shadow:none;transform:none}
.list .card:hover{background:var(--wash)}
.list .meta{flex:1;display:flex;align-items:center;justify-content:space-between;gap:16px}
.list .favicon{width:30px;height:30px;font-size:15px}
.list .desc{flex:none;max-width:45%}
.dead{opacity:.68;outline:1px dashed var(--muted)}
.snapflag{font-size:11px;margin-right:6px}
footer,#noresult,#status{text-align:center;color:var(--muted);padding:28px 0;font-size:13px}
#status:empty{display:none}
#status{padding-bottom:0}
main{padding-bottom:32px}
@media(max-width:1120px){.tiles:not(.wide){grid-template-columns:repeat(4,minmax(0,1fr))}}
@media(max-width:900px){
 .bar{height:56px}.layout{display:block;margin-top:12px}
 .anchors{top:56px;width:auto;margin:0 -4px 10px;padding:6px;display:flex;z-index:3;gap:4px;border-radius:12px;scrollbar-width:none}
 .anchors a{flex:none;padding:7px 12px;max-width:70vw;margin:0}
 .anchors b,.anchors small,.anchors svg,kbd{display:none}
 .anchors~.content .group{scroll-margin-top:116px}
}
@media(max-width:650px){
 .orb{transform:translate(-118px,-42px)}.birds{transform:translate(156px,-5px)}
 .bar,.layout{padding-inline:12px}.stats,form>svg{display:none}
 .tools,.brand{gap:7px}.brand{font-size:17px}
 .hero{grid-template-columns:94%;min-height:188px;border-radius:15px}
 .switches button{font-size:13px;padding:5px 8px}
 form{gap:4px;padding:5px 5px 5px 10px;border-radius:12px}
 form button{height:38px;padding:0 13px;border-radius:9px}
 .grid,.wide{grid-template-columns:repeat(2,minmax(0,1fr))}
 .grid,.tiles{gap:9px}.card{gap:9px;padding:12px 10px;border-radius:12px}
 .favicon{width:32px;height:32px;font-size:16px;border-radius:9px}
 .label{font-size:14px}.desc{font-size:11px}.heading{margin-bottom:10px}
 .group{margin-top:20px}h2{font-size:16px}
}
@media(max-width:359px){.grid{grid-template-columns:1fr}.switches{gap:0}.switches button{padding:5px 6px}}
@media(prefers-reduced-motion:reduce){.card{transition:none}.card:hover{transform:none}}
`
