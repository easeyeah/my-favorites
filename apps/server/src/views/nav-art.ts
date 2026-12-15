/** 静态矢量插画，仅输出当前版式使用的图形。 */
export const coast = `<svg class="landscape" viewBox="0 0 1440 320" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
<defs>
 <linearGradient id="sky" x2="0" y2="1"><stop stop-color="light-dark(#85d4e4,#14274d)"/><stop offset=".72" stop-color="light-dark(#fff2cf,#865e86)"/></linearGradient>
 <linearGradient id="sea" x2="0" y2="1"><stop stop-color="light-dark(#56bcba,#426695)"/><stop offset="1" stop-color="light-dark(#006380,#131f47)"/></linearGradient>
</defs>
<rect width="1440" height="320" fill="url(#sky)"/>
<circle class="sunset" cx="292" cy="143" r="80" fill="#fff5ce"/>
<path fill="#fff" opacity=".58" d="M0 89h71q35-45 80-17 33-74 101-22 28-6 50 27 36-11 76 12H0ZM880 61h45q26-44 67-16 30-14 58 16Z"/>
<path fill="#365372" d="M409 51q14-2 21 7 8-12 22-11-14 4-21 16-9-9-22-12m34 28q10-1 14 4 5-7 15-7-9 3-14 12Zm-62 9q8-1 12 4 5-7 13-7-8 3-12 11Z"/>
<path d="M0 143l140 49 72-8 193 36H0ZM1440 140l-130 25-116 30-155 23h401Z" fill="#56949e"/>
<path fill="url(#sea)" d="M0 214h1440v106H0z"/>
<path stroke="#fff9ce" stroke-width="3" opacity=".7" d="M195 220h190m-153 7h90m-58 8h122m-173 8h91m-34 10h64m-43 8h98m-192 9h108m-42 11h68m-11 13h76M451 247h178m137-19h207m-75 38h152m-274 33h107"/>
<path fill="#f1ffff" opacity=".48" d="M0 273q91-16 201 0t199 0q-113 23-202 6T0 288ZM446 283q95-20 238 1t290-5q-153 36-287 11t-241 5Z"/>
<g class="tower" transform="translate(1160 31)">
 <path d="M-34 182L-17 47H17L34 182Z" fill="#fff7df"/>
 <path d="M-25 110h50l4 31h-58ZM-18 54h36l4 29h-44Z" fill="#ef6248"/>
 <path d="M3 47h14l17 135H8Z" fill="#092949" opacity=".17"/>
 <path fill="#16324b" d="M-26 42h52v10h-52ZM-22 21L0 5l22 16ZM-16 21h32v21h-32ZM-7 182v-17a7 7 0 0 1 14 0v17ZM-4 93h8v12h-8Z"/>
 <path fill="#ffda83" d="M-12 24h24v15h-24z"/><path stroke="#16324b" stroke-width="3" d="M0 0v7m0 14v21"/>
 <path fill="#fff9d4" opacity=".4" d="M-16 28L-256 3v58L-16 35Z"/>
</g>
<g class="shore"><path fill="#193d52" d="M1440 167l-74 9-17-8-79 15-83 17-104 1-62 42-38 6-43 29 192-10 56 23 62 3 28 26h162Z"/>
<path fill="#45836b" d="M1440 147l-128 21-72 20-128 5-54 15 109 9 94-14 86 5 93-29Z"/>
</g><path fill="#0f3444" d="M0 204l72 21 22 30 76 25 38 40H0ZM1440 231l-119 10-88 42-123 37h330Z"/>
</svg>`

export const journal = `<svg class="print" aria-hidden="true" viewBox="0 0 480 280">
<circle cx="258" cy="179" r="152" fill="light-dark(#f6dcb0,#81513c)"/>
<g fill="#2b6253">
<path d="M286 288Q234 130 81 50q-7 125 205 238M295 243Q282 80 382 7q20 163-87 236M259 307Q355 132 472 134q-44 131-213 173"/>
<path d="M233 282Q165 190 29 209q92 104 204 73M283 203Q197 94 233 4q96 94 50 199"/>
</g>
<path d="M296 286Q243 154 101 73m185 184q18-147 84-226M272 203L239 32m48 251 151-134M216 265L57 221" fill="none" stroke="#c6d7a0" stroke-width="2"/>
<circle cx="219" cy="173" r="71" fill="#ee652c"/><circle cx="308" cy="217" r="56" fill="#ffab39"/>
<path d="M219 118q-57-1-73-57 62-8 73 57m80 55q30-56 105-51-51 61-105 51" fill="#144639"/>
<path d="M167 173q3-25 23-36m79 82q0-15 10-24" stroke="#ffdd97" stroke-width="7" fill="none" stroke-linecap="round"/>
</svg>`

const stars = Array.from({length: 95}, (_,i) =>
    `<circle cx="${(i*157)%460}" cy="${(i*i*13+i*71)%290}" r="${i%7 ? 0.9 : 1.9}"/>`
).join('')
export const orbit = `<svg class="planet" viewBox="0 0 460 290" aria-hidden="true">
<defs>
 <linearGradient id="sphere" x2=".7" y2=".9"><stop stop-color="#fff1c4"/><stop offset=".36" stop-color="#ff976e"/><stop offset=".77" stop-color="#b1477b"/><stop offset="1" stop-color="#442667"/></linearGradient>
 <clipPath id="disk"><circle cx="230" cy="143" r="86"/></clipPath>
</defs>
<g fill="#e6efff">${stars}</g>
<g transform="rotate(-20 230 143)">
<ellipse cx="230" cy="143" rx="190" ry="34" stroke="#d8d3ff" fill="none" opacity=".65"/>
<ellipse cx="230" cy="143" rx="156" ry="24" stroke="#c1aeff" stroke-width="12" fill="none"/>
<circle cx="230" cy="143" r="86" fill="url(#sphere)"/>
<g clip-path="url(#disk)" opacity=".23" fill="none" stroke="#fff2bf">
<path stroke-width="14" d="M133 101q75 21 187-5M174 190q83 20 148-4"/>
<path stroke-width="4" d="M130 120q80 15 200-6M164 175q90 17 166-5M142 78q78 19 168 0"/>
</g>
<path d="M74 143a156 24 0 0 0 312 0" stroke="#ede1ff" stroke-width="12" fill="none"/>
<path d="M40 143a190 34 0 0 0 380 0" stroke="#e5ebff" fill="none"/>
</g>
<circle cx="86" cy="63" r="15" fill="#7fd5e5"/><circle cx="356" cy="239" r="8" fill="#ffe2a4"/>
</svg>`

/** 个人主页的天空与山麓。热气球和云层独立定位，窄屏保留中心时钟。 */
export const meadow = `<svg class="meadow" viewBox="0 0 1440 940" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
<defs>
 <linearGradient id="dawn" x2="0" y2="1">
  <stop stop-color="light-dark(#a7d0f8,#171738)"/>
  <stop offset=".39" stop-color="light-dark(#fbe2d4,#48457d)"/>
  <stop offset=".62" stop-color="light-dark(#ffcc9d,#b97893)"/>
  <stop offset="1" stop-color="light-dark(#95baa5,#342c59)"/>
 </linearGradient>
 <linearGradient id="hills" x2=".2" y2="1">
  <stop stop-color="light-dark(#719c82,#3e466b)"/>
  <stop offset="1" stop-color="light-dark(#194f57,#101a35)"/>
 </linearGradient>
 <g id="balloon">
  <path d="M-15 51l6 23h18l6-23" fill="none" stroke="#694841" stroke-width="2"/>
  <path d="M-10 72h20l-2 12H-8Z" fill="#804136"/>
  <path d="M-15 57C-29 35-60 12-60-23a60 60 0 0 1 120 0c0 35-31 58-45 80Z" fill="currentColor"/>
  <path d="M-12 57C-19 33-44 4-42-27q2-43 33-55-15 16-13 57 0 36 16 82ZM12 57C19 33 44 4 42-27q-2-43-33-55 15 16 13 57 0 36-16 82Z" fill="#ffefd1"/>
  <path d="M2-82q18 78-2 139h15c14-22 45-45 45-80A60 60 0 0 0 2-82" fill="#533258" opacity=".16"/>
  <path d="M-16 55h32" stroke="#a6503a" stroke-width="6"/>
 </g>
 <g id="tree"><path d="M0 0q-36 75-3 76v21h6V76Q36 75 0 0" /></g>
</defs>
<rect width="1440" height="940" fill="url(#dawn)"/>
<circle cx="1157" cy="397" r="101" fill="#fff3c9" opacity=".4"/>
<circle cx="1157" cy="397" r="82" fill="#fff7da"/>
<path fill="#fff" opacity=".45" d="M0 216q36-38 80-17 28-87 117-41 49-12 77 28 65-7 104 30ZM944 155q37-36 87-28 58-73 129-14 47-7 73 23 76-3 98 19ZM791 346q13-20 63-25 44-57 103-2 74 0 101 27Z"/>
<use href="#balloon" class="near-balloon" transform="translate(255 244) scale(1.1)" color="#ed744e"/>
<use href="#balloon" class="far-balloon" transform="translate(1220 188) scale(.54)" color="#5170b7"/>
<use href="#balloon" transform="translate(377 332) scale(.29)" color="#c77a55"/>
<path fill="light-dark(#cb9991,#6a537e)" d="M0 387q156-57 396 59t454-4q106-47 223 7t367-78v569H0Z"/>
<path fill="light-dark(#91a894,#47496a)" d="M0 367q76 23 206 88t402 51q167-5 312 27t520-136v543H0Z"/>
<path fill="light-dark(#e8d39f,#535381)" d="M0 599q336-174 722-69t718 104v306H0Z"/>
<path fill="url(#hills)" d="M0 511q308-19 553 102t887-139v466H0Z"/>
<g fill="light-dark(#396e66,#22294e)">
 <use href="#tree" transform="translate(109 494) scale(1.5)"/><use href="#tree" transform="translate(157 543)"/>
 <use href="#tree" transform="translate(1248 521) scale(1.1)"/><use href="#tree" transform="translate(1292 469) scale(1.55)"/>
 <path d="M0 554q86 37 194 42t220 120L0 821ZM1440 531q-237 58-356 156l356 179Z"/>
</g>
<path fill="light-dark(#20545a,#171e38)" d="M0 708q190-61 530 92t910-146v286H0Z"/>
</svg>`
