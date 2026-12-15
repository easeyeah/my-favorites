/** D185 自包含湖景。远山与水面随 color-scheme 变化，窄屏裁去两侧。 */
// 按山坡斜率放置树根，树干保持竖直。两岸镜像复用同一片树林。
function grove(id: string, slope: number) {
    const trees = Array.from({ length: 26 }, (_, i) => {
        const height = 18 + ((i * 37) % 29)
        const x = i * 9
        return `<use href="#pine" transform="translate(${x} ${Math.round(x * slope) - height}) scale(${(height / 43).toFixed(2)})"/>`
    })
    return `<g id="${id}">${trees.join('')}</g>`
}

export const landscape = `<svg class="landscape" aria-hidden="true" viewBox="0 0 1200 260" preserveAspectRatio="xMidYMid slice">
<defs>
  <linearGradient id="sky" x2="0" y2="1">
    <stop stop-color="light-dark(#8bbcf2,#111c40)"/>
    <stop offset=".49" stop-color="light-dark(#f9e1cf,#475587)"/>
    <stop offset=".7" stop-color="light-dark(#ffcd99,#ac779a)"/>
    <stop offset="1" stop-color="light-dark(#76b8db,#203960)"/>
  </linearGradient>
  <radialGradient id="glow"><stop stop-color="#fff9d6" stop-opacity=".75"/><stop offset="1" stop-color="#ffd093" stop-opacity="0"/></radialGradient>
  <linearGradient id="ridge" x2="0" y2="1"><stop stop-color="#36578c"/><stop offset="1" stop-color="#7ba1c1"/></linearGradient>
  <path id="pine" d="M0 0l-3 11 1-1-3 8 2-1-4 8 3-1-5 9 4-2-6 11 9-3v12h4V39l9 3-6-11 4 2-5-9 3 1-4-8 2 1-3-8 1 1Z"/>
  ${grove('grove', 0.25)}
  ${grove('near', 0.34)}
</defs>
<rect width="1200" height="260" fill="url(#sky)"/>
<g class="orb"><circle cx="921" cy="100" r="177" fill="url(#glow)"/>
<circle cx="921" cy="100" r="36" fill="#fff7da"/></g>
<path fill="#fff" opacity=".34" d="M0 51l140-10 58 5 95-2-118 12ZM810 74l95-7 42 3 99-5-78 9ZM40 86l260-12-94 11Z"/>
<path fill="#8485b0" opacity=".6" d="M0 80l130 16 42-8 92 26 81-16 123 36 62-16 131 12 96-23 49 11 73-6 61 23 150-64 110-23v130H0Z"/>
<path fill="url(#ridge)" d="M0 47l76 34 39-10 37 16 36-5 79 44 26-7 93 31 108 4 36 20H0ZM1200 23l-70 46-26-4-90 55-31-5-81 24-58-8-61 23-80 20h497Z"/>
<path fill="#dce9fb" opacity=".65" d="M1200 23l-70 46-26-4-67 41 61-27-8 11 31-13 14 2ZM64 76l51-5 37 16-39-6-17 9 3-9Z"/>
<path fill="light-dark(#365c87,#1f3558)" d="M0 82l106 36 48-8 104 35 106 10 87 25H0ZM1200 93l-107 14-60 28-76 10-62 18-124 16h429Z"/>
<path fill="light-dark(#cbdeed,#536691)" opacity=".55" d="M0 178h1200v82H0z"/>
<path stroke="#fff6dd" opacity=".65" d="M146 185h650m66 0h92m-71 5h102m-139 4h81m-49 6h89m-58 7h45m-85 7h60m-601 2h110m-199-18h179m337 9h53m-372 16h180m179 12h64m-310 10h129"/>
<g fill="light-dark(#23446c,#132747)">
  <path d="M0 130l154 40 78 10 95 24H0ZM1200 136l-137 43-85 23h222Z"/>
  <use href="#grove" transform="translate(0 134) scale(.89)"/>
  <use href="#grove" transform="translate(160 172) scale(.52)"/>
  <use href="#grove" transform="translate(1200 139) scale(-.88 .88)"/>
  <path d="M755 217h36l-7 5h-22Z"/><path fill="#fffbef" d="M776 181v34h-18ZM779 191v24h11Z"/>
  <path class="birds" d="M206 49q10-1 16 5 2-7 14-10-9 5-13 14-8-7-17-9m45-18q6-1 11 3 2-5 10-6-7 3-9 9Zm16 31q6 0 9 3 2-4 9-5-6 3-8 8Z"/>
</g>
<g fill="light-dark(#142f52,#0c1830)">
  <path d="M0 166l280 94H0ZM1200 158l-290 102h290Z"/>
  <use href="#near" transform="translate(0 173) scale(1.1)"/>
  <use href="#near" transform="translate(1200 170) scale(-1.2 1.2)"/>
  <use href="#pine" transform="translate(47 66) scale(2.9)"/><use href="#pine" transform="translate(1136 87) scale(2.4)"/>
</g></svg>`
