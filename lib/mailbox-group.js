/**
 * mailbox 的记录 → 「每个好友各自的消息」。
 *
 * ★ 2026-11-28：这段逻辑原来是 buildMailboxHtml 里的内联代码，藏在闭包中 ——
 *   从外面碰不到，只能靠「看渲染出来的 HTML 猜」来验，结果就是测不准
 *   （UI 只渲染选中好友的正文，别的只给最后一条预览，切段必然串）。
 *   抽成纯函数之后，产品代码和测试跑的是同一份。
 *
 * @param rows    mailbox 记录（state.readRecent 的结果，任意顺序）
 * @param opts.limit   每个好友最多返回几条（取最后的）
 * @param opts.mainFp  主好友的 fp；「没有归属」的旧记录归它
 * @returns (fp) => 该好友的消息数组，按时间正序
 */
export function groupMessagesByPeer(rows, { limit = 50, mainFp = '' } = {}) {
  const byPeer = new Map();
  for (const r of rows) {
    const k = r.peerFp ?? '';
    if (!byPeer.has(k)) byPeer.set(k, []);
    byPeer.get(k).push(r);
  }
  /**
   * ★ 旧记录（改多好友之前写的）没有 peerFp，一律归主好友 ——
   *   那时候本来只有一对一，那些消息只可能是跟主好友的。
   *   但别把它归给别人，否则第二个好友的抽屉里会冒出别人的历史。
   */
  return (fp) => {
    const own = byPeer.get(fp) ?? [];
    const legacy = fp === mainFp ? (byPeer.get('') ?? []) : [];
    return [...legacy, ...own].slice(-limit);
  };
}
