import type { NavTemplate } from '@mf/shared'

const sideIndex = `
.front-nav{flex:none;position:sticky;top:88px;width:clamp(165px,15vw,220px);max-height:calc(100dvh - 110px);overflow:auto;scrollbar-width:thin}
.front-nav .jump{display:block;text-align:left;width:100%;padding:11px 14px;color:var(--text);border-radius:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.jump:hover,.jump:focus-visible{background:var(--wash);color:var(--ink)}
.topic{scroll-margin-top:90px}
@media(max-width:900px){
 .front-nav{display:flex;position:static;margin-bottom:10px;gap:6px;width:100%;padding:5px;scrollbar-width:none}
 .front-nav .jump{width:auto;flex:none;max-width:70vw;padding:7px 12px}
}
`

const desk = `
.choose{border-radius:30px;padding:7px 14px;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:none}
.choose[aria-pressed=true],.choose:hover{box-shadow:var(--shadow);background:var(--card);color:var(--ink)}
.desk-caption:not(:empty){display:flex;justify-content:center;align-items:center;gap:12px;margin-top:18px;color:var(--muted);font-size:13px}
.desk-caption a{max-width:55%;overflow-wrap:anywhere;color:var(--ink)}
.page-label{font-variant-numeric:tabular-nums;white-space:nowrap}
@media(max-width:650px){.desk-caption:not(:empty){gap:7px}.choose{font-size:13px;padding:7px 11px}}
`

const styles: Record<NavTemplate, string> = {
    grid: sideIndex + `
.is-front #dir-title{font-size:15px;color:var(--muted)}

.front-nav{padding:16px;background:var(--card);border-radius:20px;box-shadow:var(--shadow);counter-reset:nav}
.jump:before{counter-increment:nav;content:counter(nav,decimal-leading-zero);font:12px monospace;margin-right:12px;color:var(--muted)}
.topic-head svg{color:var(--ink);font-size:19px;flex:none}
.topic-head:after{content:'';height:1px;background:var(--border);flex:1;order:1}
.see{order:2}
.subtopics{display:flex;gap:12px;min-width:0;color:var(--muted);font-size:13px}
.subtopics a{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;max-width:11em}
@media(min-width:901px){.front-nav:before{content:'分类索引';display:block;padding:4px 14px 12px;font-size:13px;color:var(--muted)}}
@media(max-width:900px){.front-nav{padding:5px}.jump:before{display:none}}
@media(max-width:650px){.topic-head{flex-wrap:wrap}.subtopics:not(:empty){order:3;width:100%}.subtopics:empty{display:none}}
`,
    list: sideIndex + `
.front-nav{border-left:1px solid var(--border);padding-left:10px;counter-reset:nav}
.jump:before{counter-increment:nav;content:counter(nav,decimal-leading-zero);font:12px monospace;margin-right:12px;color:var(--ink)}
.front{counter-reset:chapter}
.topic{counter-increment:chapter;border-top:1px solid var(--border);display:grid;grid-template-columns:minmax(140px,24%) minmax(0,1fr);padding-block:14px;gap:16px}
.topic-head{align-self:start;display:block}
.topic-head:before{content:counter(chapter,decimal-leading-zero) " /";color:var(--ink);font:12px monospace}
.chapter{display:flex;align-items:center;gap:8px;padding:5px 0;max-width:100%;overflow-wrap:anywhere;text-align:left}
.chapter:before{content:'+';color:var(--muted)}
.chapter[aria-expanded=true]:before{content:'−'}
@media(max-width:900px){.front-nav{border:0;padding:0}}
@media(max-width:760px){.topic{display:block;padding-block:8px}.topic-head{display:flex}.chapter{font-size:15px}}
`,
    cards: `
.front{background:var(--card);border-radius:14px;box-shadow:var(--shadow);overflow:hidden}
.topic+.topic{border-top:1px solid var(--border)}
.topic-head{align-self:start;margin-top:5px}
.topic-head h2{font-size:14px}
.topic-head svg{flex:none}
.topic .see{font-size:20px;line-height:1}
@media(max-width:760px){.topic-head{padding:0 5px 6px;margin:0}}
`,
    home: desk + `
.desk-tabs{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:16px}
@media(max-width:760px){.desk-tabs{flex-wrap:nowrap;overflow:auto;scrollbar-width:none}}
`,
    coast: `
.topic .coast{display:flex;overflow:auto;scroll-snap-type:x mandatory;padding:4px 0 12px;scrollbar-width:thin;scrollbar-color:var(--border) transparent}
.topic .card{flex:0 0 clamp(210px,20vw,272px);scroll-snap-align:start}
.strip-controls{display:flex;gap:6px;margin-left:auto}
.strip-controls:not([hidden])+.see{margin-left:4px}
.topic .card:hover{transform:none;background:var(--wash)}
@media(max-width:650px){.topic .card{flex-basis:64vw}.strip-controls{gap:3px}}
`,
    journal: `
.front{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:34px 48px}
.topic{border-top:2px solid var(--text);padding-top:10px}
.issue{font:italic 22px Georgia;color:var(--ink)}
.topic .journal{display:block}
.topic .card:before{display:none}
.topic .card{padding:10px 0;gap:12px}
.topic .card:first-child{border:0;padding:8px 0 18px}
.topic .card:first-child .label{font-size:25px}
.topic .card:not(:first-child) .label{font-size:16px}
.topic .card:not(:first-child) .favicon{width:24px;height:24px;font-size:12px}
.topic .card:not(:first-child) .meta{display:flex;flex:1;align-items:center;justify-content:space-between;gap:14px}
.topic .card:not(:first-child) .desc{max-width:50%;-webkit-line-clamp:1;font-size:12px}
@media(max-width:760px){.front{grid-template-columns:1fr;gap:20px}}
`,
    board: `
.front{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,290px),1fr));align-items:start;gap:16px}
.topic{background:var(--card);border-radius:16px;padding:14px;box-shadow:var(--shadow)}
.topic-head{padding:0 5px 10px;border-bottom:1px solid var(--border)}
.topic button.more{border-top:1px solid var(--border);margin-top:8px}
`,
    orbit: desk + `
.front-nav{display:flex;flex-wrap:wrap;gap:6px;padding:0 18px 18px;max-height:25vh;overflow:auto;scrollbar-width:thin}
.choose{background:#ffffff15;color:white;font-size:13px}
.choose[aria-pressed=true],.choose:hover{background:#fff;color:#252453}
@media(max-width:900px){.front-nav{flex-wrap:nowrap;scrollbar-width:none}}
`,
}

export function frontStyle(template: NavTemplate) {
    return `
.is-front .folders{display:none}
#directory.is-front .card:hover{text-decoration:none}
#directory.is-front .see:hover,#directory.is-front .topic-head a:hover{color:var(--ink)}
.sample-title{margin:24px 0 12px}
.topic{min-width:0}
.topic-head{display:flex;gap:10px;align-items:center;min-width:0}
.topic-head h2{min-width:0}
.see{color:var(--muted);margin-left:auto;flex:none;font-size:13px}
.step{height:32px;width:32px;background:var(--card);box-shadow:var(--shadow);border-radius:50%;font-size:20px;line-height:1;flex:none}
.step:hover:not(:disabled){background:var(--wash);color:var(--ink)}
.step:disabled{opacity:.42;cursor:default}
${template === 'grid' || template === 'coast' ? '.topic+.topic{margin-top:26px}' : ''}
${template !== 'cards' && template !== 'list' ? '.topic-head{margin-bottom:12px}' : ''}
${styles[template]}`
}
