import { grid, list, cards, home } from './nav-classic'
import type { NavTemplate } from '@mf/shared'

// 横向目录贴在页头下方，分组跳转为两层导航留出空间。
const horizontal = `
.layout{display:block;margin-top:0}
.anchors{top:66px;display:flex;width:100%;gap:6px;scrollbar-width:thin;padding:10px 0;border-radius:0;background:var(--bg);box-shadow:none;z-index:3}
.anchors b,.anchors svg{display:none}
.anchors a{flex:none;max-width:70vw;padding:8px 15px;margin:0}
.anchors .on{background:var(--card);box-shadow:var(--shadow)}
.anchors~.content .group{scroll-margin-top:148px}
@media(max-width:900px){
 .anchors{top:56px;margin:0;scrollbar-width:none}
 .anchors~.content .group{scroll-margin-top:122px}
}
`
const coast = horizontal + `
.hero{border-radius:0;min-height:max(216px,22vw)}
.hero form,.hero form button,.anchors a{border-radius:50px}
.bar,.layout{max-width:1440px}
.coast{display:grid;grid-template-columns:repeat(auto-fill,minmax(238px,1fr));gap:16px}
.coast .card{min-height:90px}
.coast .card:after{content:'↗';color:var(--muted);align-self:flex-start;margin-left:auto}
.tiles .card{display:flex;padding:10px 12px;border-radius:50px}
.tiles .favicon{height:32px;width:32px;border-radius:50%;font-size:16px}
@media(max-width:900px){
 .hero{min-height:216px}
 .tower{transform:translate(1070px,16px) scale(.94)}
 .shore{transform:translate(26px,42px) scale(.9,.8)}
 .sunset{transform:translate(240px,0) scale(.55)}
 .tiles .card{display:grid;border-radius:16px;padding:8px 4px}
}
@media(max-width:760px){
 .coast{gap:8px;grid-template-columns:1fr}
 .coast .card{min-height:66px}
 .hero{padding-bottom:0;padding-top:45px}
 .switches{justify-self:center;padding:3px;background:color-mix(in srgb,var(--card) 90%,transparent);border-radius:30px}
 .switches [aria-pressed=true]{background:var(--wash)}
 .tower{transform:translate(905px,10px) scale(.92)}
 .shore{transform:translate(210px,66px) scale(.6)}
 .sunset{transform:translate(407px,-3px) scale(.44)}
}
`
const journal = horizontal + `
body{--bg:light-dark(#faf7ef,#1f1d1c);--card:light-dark(#fffdf9,#302d2b);--text:light-dark(#282e26,#fff6e5);--muted:light-dark(#72695b,#c6bcae);--border:light-dark(#dad3c4,#50473d)}
header{background:var(--bg);box-shadow:none}
.bar,.layout{max-width:1240px}
.hero{margin:auto;width:min(94%,1150px);min-height:265px;place-content:center start;grid-template-columns:min(55%,580px);border-radius:0;border-block:2px solid var(--text);background:none}
.print{position:absolute;right:0;bottom:0;height:100%;max-width:45%;z-index:-1}
h1,h2,.journal .label{font-family:Georgia,"Songti SC",serif}
h1{font-size:clamp(36px,4vw,64px);margin:6px 0 12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.switches{justify-content:start;margin-bottom:8px}
.switches button{font-size:13px;color:var(--muted)}
.switches button[aria-pressed=true]{color:var(--ink);background:var(--wash)}
form{border:1px solid var(--border);box-shadow:none}
form,form button{border-radius:5px}
.anchors{border-bottom:1px solid var(--border)}
.group{border-top:1px solid var(--text);padding-top:14px;margin-top:30px}
.group:first-child{border:0;margin-top:10px}
.heading svg{display:none}
h2{font-size:24px}
.journal{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));column-gap:48px;counter-reset:entry}
.journal .card,.tiles .card{background:none;box-shadow:none;border-radius:0}
.journal .card{padding:18px 0;border-top:1px solid var(--border);gap:18px}
.journal .card:before{counter-increment:entry;content:counter(entry,decimal-leading-zero);color:var(--muted);font:italic 17px Georgia}
.journal .label{font-size:20px}
.journal .desc{font-size:14px;-webkit-line-clamp:3}
.tiles .card{display:flex;padding:6px}
.tiles .favicon{width:30px;height:30px;font-size:16px}
@media(max-width:900px){
 .hero{grid-template-columns:64%;min-height:228px}
 .print{right:-6%}
 .journal{column-gap:24px}
}
@media(max-width:650px){
 .hero{grid-template-columns:100%;min-height:195px}
 h1{max-width:64%;font-size:30px}
 .print{height:110px;right:-5px;top:0}
 .journal{display:block}
 .journal .card{gap:12px;padding:12px 0}
 .journal .label{font-size:17px}
 .tiles .card{display:grid;padding:4px}
}
`
const board = horizontal + `
.hero{background:var(--card);border-radius:0;min-height:0;padding:14px 3vw;grid-template-columns:auto minmax(0,680px);align-items:center;gap:22px}
.switches{margin:0}
.switches button[aria-pressed=true]{background:var(--wash);box-shadow:none}
form{box-shadow:none;background:var(--bg);padding:4px 4px 4px 14px;border-radius:10px}
form button{height:36px;border-radius:8px}
main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:18px;align-items:start;padding-top:12px}
.group{background:var(--card);box-shadow:var(--shadow);margin:0;padding:16px;border-radius:16px;min-width:0}
.heading{margin:0 0 8px;padding:0 4px 10px;border-bottom:1px solid var(--border)}
.count{margin-left:auto;background:var(--bg)}
h2{font-size:16px}
.more{display:block;width:100%;color:var(--ink);padding:8px 0 2px;font-size:13px}
.more:hover{text-decoration:underline}
.card{padding:9px 6px;box-shadow:none;border-radius:8px}
.card:hover,.card:focus-visible{transform:none;background:var(--wash);box-shadow:none}
.favicon{width:30px;height:30px;border-radius:9px;font-size:15px}
.label{font-size:14px}
.meta{gap:0}
.desc{-webkit-line-clamp:1}
[data-top]{grid-column:1/-1;background:none;box-shadow:none;padding:0}
[data-top] .heading{border:0;margin:0}
.tiles .card{display:flex;box-shadow:var(--shadow);padding:10px}
@media(max-width:900px){
 .hero{grid-template-columns:min(100%,650px);gap:10px}
 main{gap:12px}
}
@media(max-width:650px){.tiles .card{display:grid;padding:8px 2px}}
`
const orbit = `
body{--bg:light-dark(#eef0fc,#0d1024);--card:light-dark(#fff,#1c2241)}
.layout{align-items:flex-start;gap:clamp(24px,3vw,54px)}
.console{position:sticky;top:84px;width:clamp(340px,33vw,480px);background:linear-gradient(155deg,#131638,#36357b 55%,#171b41);border-radius:26px;overflow:hidden;color:white}
.hero{background:none;grid-template-columns:100%;padding:0 18px 24px;min-height:0}
.planet{width:100%;max-height:32vh}
.switches button:not([aria-pressed=true]){color:white}
.switches button:not([aria-pressed=true]):hover{color:var(--ink)}
form{padding:5px 5px 5px 12px;gap:6px}
form button{padding:0 12px;height:38px}
form>svg,kbd{display:none}
#navsearch input{font-size:14px}
.anchors{position:static;display:flex;flex-wrap:wrap;background:none;color:#ebebff;width:100%;max-height:max(110px,calc(64dvh - 260px));padding:0 18px 18px;gap:6px;box-shadow:none}
.anchors b,.anchors svg,.anchors small{display:none}
.anchors a{padding:6px 12px;background:#ffffff12;max-width:100%;border-radius:30px}
.anchors a:hover,.anchors .on{background:#fff;color:#27295b}
.group{margin:0 0 30px}
.orbit,.tiles{display:grid;grid-template-columns:repeat(8,minmax(0,1fr));gap:8px}
@media(max-width:1279px){.orbit,.tiles{grid-template-columns:repeat(4,minmax(0,1fr))}}
@media(min-width:651px) and (max-width:900px){.orbit,.tiles{grid-template-columns:repeat(6,minmax(0,1fr))}}
.card,.tiles .card{display:grid;justify-items:center;background:none;box-shadow:none;padding:10px 6px;gap:10px}
.card:hover{background:var(--card)}
.card>span:last-child{max-width:100%;white-space:nowrap;text-overflow:ellipsis;overflow:hidden;font-size:13px}
.favicon{height:58px;width:58px;border-radius:18px;font-size:26px;box-shadow:0 5px 12px #24275c15,inset 0 0 0 1px #ffffff42}
.favicon img{border-radius:18px;padding:9px}
[data-top]{padding:20px;border-radius:24px;background:var(--card)}
@media(max-width:900px),(max-height:600px){
 .layout{display:block}
 .console{position:relative;top:auto;width:auto;margin-bottom:20px}
 .hero{grid-template-columns:min(100%,500px);padding:0 12px 14px}
 .planet{height:150px}
 .anchors{flex-wrap:nowrap;margin:0;max-height:none}
 .group{scroll-margin-top:80px}
}
@media(max-width:650px){
 .orbit,.tiles{grid-template-columns:repeat(4,minmax(0,1fr));gap:4px}
 .favicon{height:46px;width:46px;border-radius:14px}
 [data-top]{padding:12px}
}
`

export const layoutStyles: Record<NavTemplate, string> = { grid, list, cards, home, coast, journal, board, orbit }
