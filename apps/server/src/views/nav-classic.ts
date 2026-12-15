/** D187 基础模板的版式。每页只注入选中的一套。 */
export const grid = `
.layout{gap:28px}
.anchors{border-radius:22px;padding:18px 13px}
.anchors a{padding:13px 14px}
.anchors .on{box-shadow:inset 3px 0 var(--accent)}
.hero{min-height:clamp(245px,22vw,352px);padding-bottom:52px;border-radius:24px}
[data-top]{margin:-36px 24px 32px;position:relative;padding:15px 20px 17px;background:color-mix(in srgb,var(--card) 95%,transparent);backdrop-filter:blur(14px);border-radius:20px;box-shadow:0 10px 32px #1b325b0d,0 1px 4px #12265308}
[data-top] .heading{gap:6px;margin:0 0 6px 8px}
[data-top] h2{font-size:13px;color:var(--muted)}
[data-top] .heading svg{font-size:14px}
.tiles .card{background:none;box-shadow:none;padding:6px;gap:8px}
.tiles .card:hover{background:var(--wash)}
.tiles .favicon{width:46px;height:46px;border-radius:15px;font-size:22px}
.group:not([data-top]) .heading:after{content:"";height:1px;background:var(--border);flex:1;margin-left:8px}
.grid{grid-template-columns:repeat(auto-fill,minmax(225px,1fr));gap:16px}
.grid .card{min-height:88px;padding:17px;gap:14px}
.grid .favicon{width:42px;height:42px}
.grid .card:hover{box-shadow:0 8px 24px #132a5012,inset 0 0 0 1px var(--accent)}
@media(max-width:900px){
 .anchors{padding:6px}.anchors a{padding:7px 12px}
 [data-top]{margin:-25px 10px 22px;padding:12px}
 .hero{min-height:216px;padding-bottom:32px}
}
@media(max-width:650px){
 .hero{min-height:188px;padding-bottom:28px;border-radius:16px}
 .tiles .favicon{width:36px;height:36px;font-size:18px;border-radius:11px}
 .tiles .card{gap:5px;font-size:12px}
 .grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:9px}
 .grid .card{min-height:74px;padding:10px;gap:9px}
 .grid .favicon{height:32px;width:32px}
}
@media(max-width:359px){.grid{grid-template-columns:1fr}}
`

export const list = `
body{--bg:light-dark(#fdfdfb,#151617);--card:var(--bg);--text:light-dark(#222627,#f3f4f0);--muted:light-dark(#697173,#a9b1b3);--border:light-dark(#e5e7e6,#303436)}
header{box-shadow:none;border-bottom:1px solid var(--border)}
.bar,.layout{max-width:1180px}
.layout{flex-direction:row-reverse;gap:60px;margin-top:36px}
.hero{background:none;min-height:0;padding:0;display:flex;gap:16px;align-items:center;border-radius:0;overflow:visible}
.switches{margin:0;gap:3px}
.switches button{color:var(--muted);padding:6px 10px;border-radius:8px;font-size:13px}
.switches button[aria-pressed=true]{background:var(--wash);color:var(--ink);box-shadow:none}
form{flex:1;box-shadow:none;padding:4px 4px 4px 12px;border-radius:10px;background:color-mix(in srgb,var(--text) 5%,var(--bg));gap:8px;min-width:0}
form:focus-within{box-shadow:0 0 0 2px var(--accent)}
form button{height:34px;padding:0 16px;border-radius:7px}
#navsearch input{font-size:14px}
main{counter-reset:chapter}
.group{display:grid;grid-template-columns:minmax(118px,22%) minmax(0,1fr);align-items:start;gap:20px;border-top:1px solid var(--border);padding-top:18px;margin-top:24px;counter-increment:chapter}
.heading{position:sticky;top:86px;display:block;padding:8px 0;margin:0}
.heading:before,.anchors a:before{font:500 12px ui-monospace,monospace;color:var(--ink);letter-spacing:.06em}
.heading:before{content:counter(chapter,decimal-leading-zero) "  /";display:block;margin-bottom:9px}
h2{font-size:17px}
.heading svg,.anchors svg,.count{display:none}
.list{box-shadow:none;border-radius:0}
.list .card{padding:10px 8px;border-radius:8px}
.list .card:after{content:'↗';color:var(--muted);font-size:15px}
.list .card:hover:after{color:var(--ink)}
.list .label{font-size:14px;font-weight:560}
.list .favicon{height:24px;width:24px;font-size:12px;border-radius:6px}
.list .favicon img{padding:1px;border-radius:5px}
.list .desc{font:12px ui-monospace,monospace}
.anchors{width:190px;border-left:1px solid var(--border);box-shadow:none;border-radius:0;padding:4px 0 4px 18px;counter-reset:categories}
.anchors a{counter-increment:categories;margin:1px 0;gap:12px;padding:9px 12px;font-size:13px}
.anchors a:before{content:counter(categories,decimal-leading-zero)}
@media(max-width:900px){
 .layout{margin-top:8px}.anchors{width:auto;padding:6px;border:0}
 .heading{top:120px}
}
@media(max-width:760px){
 .hero{display:block}.switches{justify-content:start;margin-bottom:10px}
 .group{display:block;padding-top:4px;margin-top:14px}
 .heading{position:static;display:flex;gap:10px;padding:10px 8px}
 .heading:before{margin:0}
 .list .meta{gap:6px}.list .desc{font-size:10px}
}
`

/** cards 沿用存量模板 ID。每行一类，站点占一个短链接位。 */
export const cards = `
body{--bg:light-dark(#f5f7fa,#131821)}
.bar,.layout{max-width:1360px}
.layout{display:block}
.hero{background:none;min-height:0;display:flex;align-items:center;justify-content:space-between;gap:16px;padding:0;overflow:visible}
.switches{margin:0;gap:2px}
.switches button{padding:7px 12px;color:var(--muted)}
.switches [aria-pressed=true]{color:var(--ink)}
form{flex:1;max-width:680px;box-shadow:var(--shadow);border-radius:12px}
form button{height:36px;border-radius:9px}
form:focus-within{box-shadow:0 0 0 2px var(--accent)}
.anchors{display:flex;top:66px;gap:4px;z-index:2;border-radius:0;box-shadow:none;background:var(--bg);width:100%;padding:8px 0;margin:0 0 10px;scrollbar-width:thin}
.anchors a{flex:none;padding:6px 12px;max-width:65vw}
.anchors b,.anchors svg,.anchors small{display:none}
.anchors .on{background:var(--card)}
.group,.topic{display:grid;grid-template-columns:minmax(116px,14%) minmax(0,1fr);gap:16px;align-items:start;padding:14px 18px;background:var(--card);scroll-margin-top:146px}
.group{margin-top:10px;border-radius:12px}
.heading{margin:6px 0;gap:6px}
.heading svg,.topic-head svg{width:16px;color:var(--ink)}
h2,.label{font-size:14px}
.count{display:none}
.cards,.tiles{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:4px 10px}
.cards .card,.tiles .card{display:flex;gap:8px;box-shadow:none;border-radius:8px;padding:7px;font-size:14px}
.card:hover,.card:focus-visible{transform:none;background:var(--wash)}
.favicon,.tiles .favicon{height:20px;width:20px;border-radius:5px;font-size:11px;background:var(--bg);color:var(--muted)}
.favicon img{padding:0;border-radius:4px}
.cards .desc{display:none}
.label{font-weight:500}
@media(max-width:1120px){.cards,.tiles{grid-template-columns:repeat(4,minmax(0,1fr))}}
@media(max-width:900px){.anchors{top:56px}.cards,.tiles{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media(max-width:760px){
 .hero{display:block}.switches{margin-bottom:10px}
 .group,.topic{display:block;padding:10px}
 .heading{margin:0 0 6px 6px}
 .cards,.tiles,.tiles:not(.wide){grid-template-columns:repeat(2,minmax(0,1fr));gap:2px}
 .tiles .card,.cards .card{font-size:13px;padding:7px 5px}
}
`

export const home = `
body{--glass:color-mix(in srgb,var(--card) 82%,transparent);--sky-text:light-dark(#203556,#f7f7ff);min-height:100vh;isolation:isolate}
.meadow{position:fixed;inset:0;width:100%;height:100%;z-index:-1;pointer-events:none}
header{position:relative;background:none;color:var(--sky-text);box-shadow:none}
.tools{color:inherit}
.tools button{background:var(--glass)}
.stats{display:none}
.layout{display:block;max-width:1050px;margin:0 auto}
.hero{background:none;min-height:0;padding:clamp(20px,6vh,80px) 0 30px;overflow:visible;grid-template-columns:min(650px,100%)}
#greeting{color:var(--sky-text);margin-bottom:26px;line-height:1.2}
#greeting strong{font-weight:600;letter-spacing:.05em}
#greeting small{font-size:16px;margin-left:16px}
#greeting time{display:block;font:500 clamp(68px,8vw,110px)/1.12 -apple-system,BlinkMacSystemFont,sans-serif;letter-spacing:-.055em;font-variant-numeric:tabular-nums;margin-bottom:8px}
.switches{background:var(--glass);padding:4px;justify-self:center;border-radius:24px;margin-bottom:12px}
.switches button{color:var(--muted)}
.switches [aria-pressed=true]{color:var(--ink)}
form{border-radius:36px;box-shadow:0 12px 32px #2f325524;padding-left:22px}
form button{border-radius:30px}
.group{margin:0 auto;scroll-margin-top:14px}
[data-top]{margin:0 auto 26px;width:min(100%,800px)}
[data-top] .heading{justify-content:center;color:var(--sky-text);margin-bottom:6px}
[data-top] h2{font-size:14px}
[data-top] .heading svg{display:none}
.tiles:not(.wide){grid-template-columns:repeat(8,minmax(0,1fr));gap:6px}
.tiles:not(.wide) .card{background:none;box-shadow:none;padding:8px 2px;color:var(--sky-text)}
.tiles:not(.wide) .card>span:last-child{background:var(--glass);color:var(--text);padding:2px 9px;border-radius:20px;font-weight:550}
.tiles:not(.wide) .favicon{width:56px;height:56px;border-radius:50%;font-size:24px;box-shadow:0 4px 16px #1f315028,0 0 0 3px var(--glass)}
.tiles:not(.wide) img{border-radius:50%;padding:10px}
.shelf{background:var(--glass);backdrop-filter:blur(18px);border-radius:28px;padding:22px 24px;box-shadow:0 14px 56px #10203c1a}
.anchors{display:flex;position:static;background:none;box-shadow:none;width:100%;padding:0 0 12px;margin:0;gap:8px;scrollbar-width:thin;border-radius:0}
.anchors b,.anchors svg,.anchors small{display:none}
@media(min-width:761px){.anchors{flex-wrap:wrap;max-height:138px}}
.anchors a{flex:none;padding:8px 12px;border-radius:24px;max-width:75%;margin:0}
.anchors .on{background:var(--card);box-shadow:var(--shadow)}
.shelf .heading{margin:12px 0}
.shelf[data-paged] .heading{display:none}
.shelf .anchors~.group{scroll-margin-top:14px}
.wide{grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
.wide .card{display:flex;padding:12px;border-radius:14px;gap:10px;font-size:14px}
.wide .card>span:last-child{min-width:0}
.wide .favicon{width:32px;height:32px;font-size:16px;border-radius:10px}
#status:not(:empty),#noresult,footer{width:fit-content;max-width:100%;margin:0 auto 18px;padding:6px 18px;background:var(--glass);border-radius:25px;color:var(--text)}
@media(max-aspect-ratio:6/5){
 .near-balloon{transform:translate(445px,185px) scale(.7)}
 .far-balloon{transform:translate(986px,120px) scale(.4)}
}
@media(max-width:760px){
 .tiles:not(.wide){grid-template-columns:repeat(4,minmax(0,1fr))}
 .tiles:not(.wide) .favicon{width:44px;height:44px;font-size:19px}
 .wide{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
 .wide .card{padding:9px;gap:7px;font-size:13px}
 .shelf{padding:12px;border-radius:20px}
 .hero{padding:22px 0}
 #greeting{font-size:16px;margin-bottom:18px}
 #greeting small{font-size:14px;margin-left:8px}
 .anchors a{padding:6px 12px}
 .near-balloon{transform:translate(553px,139px) scale(.5)}
 .far-balloon{transform:translate(878px,107px) scale(.3)}
}
`
