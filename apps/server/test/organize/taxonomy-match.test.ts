/**
 * D128：分类调优的确定性层——同义主题归一、顶级/子目录精确复用。
 * 只测纯函数，不访问库与网络。
 */
import { describe, expect, it } from "vitest";
import {
  canonicalTopicName,
  matchExistingChildFolder,
  matchExistingTopFolder,
} from "../../src/services/organize/organize-task-plan";

const folder = (id: string, name: string, parent_id: string | null = null) => ({
  id,
  name,
  parent_id,
  is_system_inbox: 0,
});

describe("canonicalTopicName", () => {
  it("归一确定性别名", () => {
    expect(canonicalTopicName("Web前端")).toBe("前端开发");
    expect(canonicalTopicName("前端框架")).toBe("前端框架");
    expect(canonicalTopicName("网络爬虫")).toBe("数据采集");
    expect(canonicalTopicName("数据抓取")).toBe("数据采集");
    expect(canonicalTopicName("UI组件库")).toBe("组件库");
    expect(canonicalTopicName("设计软件")).toBe("设计工具");
  });

  it("未知名称原样保留，含糊名称清空", () => {
    expect(canonicalTopicName("量子计算")).toBe("量子计算");
    expect(canonicalTopicName("工具")).toBe("");
  });
});

describe("matchExistingTopFolder", () => {
  const folders = [
    folder("b", "B 开发"),
    folder("d", "D 设计"),
    folder("shop", "购物电商"),
    folder("biz", "商业"),
    folder("prod", "产品设计"),
    folder("soft", "软件开发"),
    folder("misc", "其他"),
    folder("child", "B01 前端", "b"),
  ];

  it("编号前缀/包含关系唯一时复用", () => {
    expect(matchExistingTopFolder("技术开发", folders)).toBe("b");
    expect(matchExistingTopFolder("设计与创作", folders)).toBe("d");
    expect(matchExistingTopFolder("电商", folders)).toBe("shop");
    expect(matchExistingTopFolder("商业服务", folders)).toBe("biz");
  });

  it("歧义、通用名、非顶级目录不复用", () => {
    expect(matchExistingTopFolder("设计", [folder("d1", "D 设计"), folder("d2", "D2 设计")])).toBeNull();
    expect(matchExistingTopFolder("工具", folders)).toBeNull();
    expect(matchExistingTopFolder("前端", folders)).toBeNull();
    expect(matchExistingTopFolder("其他", folders)).toBeNull();
  });
});

describe("matchExistingChildFolder", () => {
  const folders = [
    folder("b", "B 开发"),
    folder("b01", "B01 前端", "b"),
    folder("b07", "B07 博客", "b"),
    folder("b02", "B02 后端", "b"),
  ];

  it("精确名/编号前缀/唯一前缀都命中", () => {
    expect(matchExistingChildFolder("博客", "b", folders)).toBe("b07");
    expect(matchExistingChildFolder("前端开发", "b", folders)).toBe("b01");
    expect(matchExistingChildFolder("后端", "b", folders)).toBe("b02");
  });

  it("父目录不匹配时不跨目录复用", () => {
    expect(matchExistingChildFolder("博客", "d", folders)).toBeNull();
  });
});
