/** D274：双向同步默认开启。用户主动关闭后记住选择；暂停、退出和断开只停引擎。 */
import { browser } from 'wxt/browser'
import { getConfig, type ExtensionConfig } from './api'
import { GENERATION_KEY, SNAPSHOT_KEY } from './sync-storage'

export const FAVORITES_SYNC_RESUME_KEY = 'mfSyncResumeAfterPause'

export function wantsFavoritesSync(
    cfg: Pick<ExtensionConfig, 'token' | 'favoritesSync' | 'favoritesSyncPref'>,
): boolean {
    if (!cfg.token || cfg.favoritesSyncPref === false) return false
    return cfg.favoritesSyncPref === true || cfg.favoritesSync === true
}

/** 旧安装首次连接会写下 favoritesSync:false。从未对齐过的，按新默认开启；开过又关掉的保持关闭。 */
export async function migrateFavoritesSyncDefault(): Promise<void> {
    const cfg = await getConfig()
    if (!cfg.token || cfg.favoritesSyncPref !== undefined) return
    if (cfg.favoritesSync === true) {
        await browser.storage.local.set({ favoritesSyncPref: true })
        return
    }
    if (cfg.favoritesSync !== false) return
    const stored = await browser.storage.local.get([SNAPSHOT_KEY, GENERATION_KEY])
    const usedSync = Boolean(stored[SNAPSHOT_KEY] || stored[GENERATION_KEY])
    await browser.storage.local.set({ favoritesSyncPref: usedSync ? false : true })
}

export async function rememberFavoritesSyncPref(on: boolean): Promise<void> {
    await browser.storage.local.set({ favoritesSyncPref: on })
}

export async function markSyncResumeAfterPause(resume: boolean): Promise<void> {
    await browser.storage.local.set({ [FAVORITES_SYNC_RESUME_KEY]: resume })
}

export async function takeSyncResumeAfterPause(): Promise<boolean> {
    const stored = await browser.storage.local.get(FAVORITES_SYNC_RESUME_KEY)
    const resume = stored[FAVORITES_SYNC_RESUME_KEY] === true
    if (stored[FAVORITES_SYNC_RESUME_KEY] !== undefined)
        await browser.storage.local.remove(FAVORITES_SYNC_RESUME_KEY)
    return resume
}
