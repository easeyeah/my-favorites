/** 24 单位网格。只存几何路径，React、原生 DOM 和服务端模板各自负责渲染。 */
const folder = 'M3 7V5a1 1 0 0 1 1-1h5l3 3h8a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z'
const cloud = 'M7 16a4.5 4.5 0 0 1-.7-8.94A6 6 0 0 1 17.6 8 4 4 0 0 1 17 16Z'
export const iconPaths = {
    bookmark: 'M5 21V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16l-7-4Z',
    folder,
    create: folder + 'M9 13.5h6m-3-3v6',
    selected: folder + 'M9 13.5l2 2 4-4',
    inbox: 'M3 13 6 4h12l3 9v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1ZM3 13h5l2 3h4l2-3h5',
    edit: 'M4 16 16 4a2.83 2.83 0 0 1 4 4L8 20l-5 1Zm10-10 4 4m-5 10h8',
    camera: 'M3 8a1 1 0 0 1 1-1h3l2-3h6l2 3h3a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1ZM15.5 13a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0',
    settings: 'M3 7h4m5 0h9M3 17h9m5 0h4M12 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0m5 10a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0',
    spark: 'M10 4Q11 12 18 13 11 14 10 22 9 14 2 13 9 12 10 4ZM18 2v6m-3-3h6',
    shield: 'M12 2 4 5v6q0 7 8 11 8-4 8-11V5ZM9 12l2 2 4-5',
    open: 'M14 4h6v6m0-6L10 14m0-9H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-5',
    close: 'M5 5l14 14M5 19 19 5',
    check: 'm5 12 5 5 9-10',
    done: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12l3 3 5-6',
    alert: 'M12 3 2 20h20ZM12 9v4m0 3v.2',
    clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
    search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6',
    globe: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M3 12h18M12 3q-7 9 0 18 7-9 0-18',
    calendar: 'M4 5h16v15H4ZM8 3v4m8-4v4M4 10h16m-12 5h3',
    file: 'M5 3h9l5 5v13H5ZM14 3v6h5M9 13h6m-6 4h4',
    bolt: 'M14 2 4 14h7l-1 8 10-12h-7Z',
    library: 'M4 4v16M8 4v16m4-16v16m3-15 5 14',
    sun: 'M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',
    cloud,
    rain: cloud + 'M9 19l-1 2m5-2-1 2m5-2-1 2',
    storm: cloud + 'M13 12l-3 6h4l-2 4',
    fog: cloud + 'M4 20h16',
    snow: 'M12 2v20M3 7l18 10M3 17 21 7M9 4l3 3 3-3M9 20l3-3 3 3',
} as const
export type IconName = keyof typeof iconPaths

/** 仅用于静态模板，图形不接收用户输入。 */
export function inlineIcon(name: IconName): string {
    return `<svg aria-hidden="true" width="1.15em" height="1.15em" style="vertical-align:-.2em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${iconPaths[name]}"/></svg>`
}
