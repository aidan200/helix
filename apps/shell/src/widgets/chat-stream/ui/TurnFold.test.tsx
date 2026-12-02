/**
 * TurnFold 态切换补偿纯函数用例（几何矩阵）。
 *
 * 零扰动不变式的执行面：computeFoldCompensation 决定折叠↔展开时 scrollTop 补多少。
 * 四个几何场景钉住：上方（补 Δ）/ 下方（不补）/ 跨视口顶（不补——Δ 部分在视口内）/
 * 零变化与无效高度（不补）。
 */
import { describe, expect, it } from "vitest";
import { computeFoldCompensation } from "./TurnFold";

describe("computeFoldCompensation", () => {
  it("视口上方的轮：切换前底边 ≤ scrollTop → 返回 Δ（展开为正、折叠为负）", () => {
    // 上方轮展开：占位 144 → 实测 3000，底边 100+144=244 ≤ scrollTop 15000
    expect(computeFoldCompensation(144, 3000, 100, 15000)).toBe(2856);
    // 上方轮折叠：3000 → 144
    expect(computeFoldCompensation(3000, 144, 100, 15000)).toBe(-2856);
  });

  it("视口下方的轮：切换前顶边 ≥ scrollTop → 返回 0（不影响视口内容）", () => {
    expect(computeFoldCompensation(144, 3000, 16000, 15000)).toBe(0);
  });

  it("跨越视口顶的轮：切换前底边 > scrollTop → 返回 0（Δ 部分在视口内，补了反跳）", () => {
    // 顶边 14900 在视口上方、底边 15044 跨过 scrollTop 15000
    expect(computeFoldCompensation(144, 3000, 14900, 15000)).toBe(0);
  });

  it("底边恰等于 scrollTop：视为上方（补 Δ）——边界归上方避免临界漏补", () => {
    expect(computeFoldCompensation(100, 200, 14900, 15000)).toBe(100);
  });

  it("无效输入：Δ<1 或高度 ≤0 → 0", () => {
    expect(computeFoldCompensation(100, 100.5, 10, 1000)).toBe(0);
    expect(computeFoldCompensation(0, 3000, 10, 1000)).toBe(0);
    expect(computeFoldCompensation(3000, 0, 10, 1000)).toBe(0);
  });
});
