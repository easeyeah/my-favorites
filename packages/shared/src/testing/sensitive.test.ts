/**
 * D43 敏感宿主启发式单测 —— 一律合成域名（*.example 族），不引用任何真实站点。
 */
import { describe, expect, it } from 'vitest'
import {
    isSensitiveContent,
    isSensitiveHost,
    matchSensitiveHost,
    matchSensitiveTitle,
    normalizeSensitiveWord,
    PRIVATE_FOLDER_NAME,
} from '../domains/privacy/sensitive'

describe('isSensitiveHost', () => {
    it('通用词素子串命中', () => {
        expect(isSensitiveHost('https://pornclips.example/')).toBe(true)
        expect(isSensitiveHost('https://www.hentai-draw.example')).toBe(true)
        expect(isSensitiveHost('https://xxx-vids.example')).toBe(true)
        expect(isSensitiveHost('https://nsfw.art.example')).toBe(true)
        expect(isSensitiveHost('http://fetish-archive.example')).toBe(true)
    })

    it('成人专用 TLD 命中', () => {
        expect(isSensitiveHost('https://myshop.example.xxx')).toBe(true)
        expect(isSensitiveHost('https://blog.porn')).toBe(true)
    })

    it('sex/jav 类短词只在标签前缀命中', () => {
        expect(isSensitiveHost('https://sex-toys-guide.example')).toBe(true)
        expect(isSensitiveHost('https://moster.example.jav')).toBe(true)
        expect(isSensitiveHost('https://jav-club.example')).toBe(true)
    })

    it('假阳性防护：词中短词不误伤', () => {
        expect(isSensitiveHost('https://javascript-tutorial.example')).toBe(false)
        expect(isSensitiveHost('https://essex-county-museum.example')).toBe(false)
        expect(isSensitiveHost('https://javadev.example')).toBe(false)
    })

    it('正常站点不误伤', () => {
        for (const url of [
            'https://github.example',
            'https://news.ycombinator.example',
            'https://www.douban.example/movie',
            'https://pancake-recipes.example',
        ]) {
            expect(isSensitiveHost(url)).toBe(false)
        }
    })

    it('解析失败返回 false（保守处理归隐私门）', () => {
        expect(isSensitiveHost('not a url')).toBe(false)
        expect(isSensitiveHost('')).toBe(false)
        expect(isSensitiveHost('javascript:alert(1)')).toBe(false)
    })

    it('私人收藏目录名常量', () => {
        expect(PRIVATE_FOLDER_NAME).toBe('私人收藏')
    })
})

describe('D122 实证站点词素：真实库盘点漏判清单回归', () => {
    it('通用词素接不住的实证成人域名全部命中（2026-12-01 preview-eval 真实库盘点）', () => {
        const missed = [
            'https://www.hgsp99.com/vod/1',
            'https://biluba.com/video/abc',
            'https://hsex.icu/thread/1',
            'https://welfarehub.net/gallery',
            'https://lsjbk.netlify.app/posts/1',
            'https://zh.fikfapcams.com/live',
            'https://xiaoyakankan.com/v/1',
            'https://www.xiaobi138.com/play',
            'https://www.sstuku50.xyz/p/1',
            'https://xn--4ia-1024newcom-2z4y408c5i8fuw3eipub.www-1024new-com.com/content/1',
            'https://zh.xhchannel.com/video/1',
            'https://tiktoksex.net/feed',
            'https://www.photos18.com/p/1',
            'https://xvzz.cc/watch/1',
            'https://asiamodel.click/g/1',
            'https://aamodel.xyz/g/1',
            'https://www.jpnst.com/p/1',
            'https://www.ririgan11.buzz/v/1',
            'https://xnii.cc/p/1',
        ]
        for (const url of missed) expect(isSensitiveHost(url)).toBe(true)
        // 接受的残余漏判：v576l1k7g77s98a8s9b7.119460.xyz（做爱影院）——纯随机子域+数字域名无任何词素，
        // host 启发式按原则不收录（滥判风险）；漏判由整理「未归类」兜底与保护计数接住（D122）
    })

    it('扩充后仍不误伤：正规开发/工具/机构域名保持放行', () => {
        for (const url of [
            'https://www.avast.com/free-antivirus',
            'https://javascript.info/tutorial',
            'https://essex.ac.uk/research',
            'https://sussex.university.edu/',
            'https://www.4khdr.cn/forum',
            'https://www.66ys.cc/',
            'https://www.yunfaka.com/buy', // 发卡平台不属于敏感（用户自己会分类）
        ]) {
            expect(isSensitiveHost(url)).toBe(false)
        }
    })
})

describe('D123 用户词表：内置之外用户自增删的词素', () => {
    it('用户词素按 host 包含命中，内置词表不受影响', () => {
        expect(isSensitiveHost('https://something-random.example')).toBe(false)
        expect(isSensitiveHost('https://something-random.example', { words: ['random'] })).toBe(true)
        // 内置词表仍然生效
        expect(isSensitiveHost('https://pornclips.example', { words: [] })).toBe(true)
    })

    it('用户词素可命中中文标题（域名无法表达的信号）', () => {
        expect(matchSensitiveTitle('【探花】某段视频合集', { words: ['探花'] })?.token).toBe('探花')
        expect(matchSensitiveTitle('正常的技术文档', { words: ['探花'] })).toBeNull()
        expect(isSensitiveContent('https://docs.example/guide', '黑料不打烊', { words: ['黑料'] })).toBe(true)
    })

    it('命中详情带 kind 与 token（设置页展示用）', () => {
        expect(matchSensitiveHost('https://pornclips.example')?.kind).toBe('contains')
        expect(matchSensitiveHost('https://blog.porn')?.kind).toBe('tld')
        expect(matchSensitiveHost('https://my-random-host.example', { words: ['random'] })?.kind).toBe('user')
    })

    it('空词素/空串不误命中', () => {
        expect(isSensitiveHost('https://docs.example', { words: [''] })).toBe(false)
        expect(matchSensitiveTitle('任意标题', { words: [] })).toBeNull()
    })
})

describe('normalizeSensitiveWord：词表落库口径', () => {
    it('完整 URL 取 host、去 www、转小写', () => {
        expect(normalizeSensitiveWord('https://WWW.Random-Site.COM/path?q=1')).toBe('random-site.com')
        expect(normalizeSensitiveWord('  Random-Site.com  ')).toBe('random-site.com')
        expect(normalizeSensitiveWord('.random-site.com.')).toBe('random-site.com')
    })

    it('中文标题词按原样保留（不转拼音、不剥字）', () => {
        expect(normalizeSensitiveWord('探花')).toBe('探花')
        expect(normalizeSensitiveWord('黑料不打烊')).toBe('黑料不打烊')
    })

    it('非法输入返回 null（路由 400 invalid_pattern）', () => {
        expect(normalizeSensitiveWord('')).toBeNull()
        expect(normalizeSensitiveWord('a')).toBeNull() // 单字符过短
        expect(normalizeSensitiveWord('two words')).toBeNull() // 含空白
        expect(normalizeSensitiveWord('a/b')).toBeNull() // 含斜杠
        expect(normalizeSensitiveWord('https://')).toBeNull() // 解析失败
        expect(normalizeSensitiveWord('x'.repeat(40))).toBeNull() // 超长
    })
})
