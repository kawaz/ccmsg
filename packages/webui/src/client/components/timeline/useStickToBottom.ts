// 末尾追従: 読み手が最下部付近を見ている時だけ自動スクロール追従し、
// 上にスクロールしている間は追従しない。
//
// 末尾へ寄せるのは:
// - 開いた時 (mount / 別セッション) と、Timeline タブが非表示 → 表示に
//   切り替わった時 (タブ往復では Timeline が unmount されず scrollTop が
//   残るため、head 表示では最新を見せるよう寄せ直す)
// - 初回の読み込みが届いた時 (位置を問わず必ず: まだ top に居る状態を
//   「離れた」と誤認すると末尾ジャンプが動かなくなる)
// - live tail の追記で、読み手が最下部付近に居た時 (遡って読んでいる最中を
//   吹っ飛ばさない)
// - 行の列の末尾の表示 (末尾の経過時間の上の agent の数の行、プロセスの停止の
//   行) が追記無しに出入りした時も、追記と同じ条件で (DR-0054 §4、DR-0080 §2)。読み手が自分で最下部まで来た後は
//   保持が無く、scroll anchoring を持たないブラウザ (WebKit) では伸びた分だけ
//   末尾が隠れる
// いずれも位置 (`/timeline/<uuid>`) を張っていない (head) 時だけ。位置への
// 着地は usePositionLanding が持つ。
//
// 寄せ方は 1 発の書き込みでなく保持 (useScrollHold): 初期 fetch の大量行は
// markdown / highlight の非同期差し替えで effect の後も伸びるので、1 度書いた
// だけでは上に取り残される。追従は機械的な寄せ直しなので一瞬で動かす
// (DR-0056) — 高頻度で届く tail 行ごとにアニメーションが重なるとかえって
// 読みにくく、遅れて追いつかない。
//
// ユーザの操作で smooth に動いている途中 (scrollHold.movingTo()) は、今の位置で
// なく行き先で最下部付近かを測り、追記にも追従しない。途中の位置は読み手が
// 選んだ位置ではない: 末尾から日付の帯の ↑ で上へ動き始めた直後はまだ最下部
// 付近に見え、そこで追従すると押した移動を打ち消す。⤓ で末尾へ動いている途中に
// 追記が来ても、行き先を保つのは保持の側で、動き終わりに伸びた末尾へ置き直す。
import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import { USER_SCROLL_EVENTS, type ScrollHold } from "../../useScrollHold.ts";
import { useEffectEvent } from "../../useEffectEvent.ts";
import { classifyEndChange, type EndMark } from "./transcript-end.ts";

/** 「最下部付近」のしきい値 (px)。ちょうど末端に張り付いていなくても数行分の
 * 余裕は追従対象にする、というよくあるチャット UI の慣習値。 */
const NEAR_BOTTOM_PX = 80;

export function useStickToBottom({
  sid,
  end,
  atHead,
  visible,
  content,
  endShape,
  scrollRef,
  scrollHold,
  onScrollMeasured,
  onUserScrollIntent,
}: {
  sid: string;
  /** 読み込み済みの transcript の終わり (`timeline.end`)。 */
  end: number;
  /** 位置を張っていない (URL の position が "head")。 */
  atHead: boolean;
  /** Timeline タブが実際に画面に出ているか。 */
  visible: boolean;
  /** 描いている内容 (group の列)。変わるたびに scroller へ listener を付け直す
   * (scroller は読み込みが届くまで描かれない)。 */
  content: unknown;
  /** 行の列の末尾の、追記無しに高さが変わる表示の形 (agent の数の行、プロセスの
   * 停止の行があるか)。`Object.is` で比べるので値で比べられる形で渡す。変わった時、
   * 追記と同じ条件で末尾へ寄せる。 */
  endShape?: unknown;
  scrollRef: { readonly current: HTMLElement | null };
  scrollHold: ScrollHold;
  /** scroller を測るたびに、その結果 (最下部付近か) を渡す先。 */
  onScrollMeasured: (scroller: HTMLElement, nearBottom: boolean) => void;
  /** 読み手自身のスクロール操作 (wheel / touch / キー / scrollbar) を渡す先。 */
  onUserScrollIntent: () => void;
}): {
  /** 「更新」の後: 末尾へ寄せ、続く追記にも追従する状態に戻す。 */
  resumeFollowing: () => void;
} {
  // 今、読み手は最下部付近を見ているか。scroll イベント (rAF で間引く) でだけ
  // 更新する — DOM 位置に依存する値を state に上げると余計な再レンダーを誘発
  // するので ref に留める。初期値 true: マウント直後 (まだ何もスクロールして
  // いない) は最下部相当とみなし、直後に届く tail に追従する。
  const nearBottomRef = useRef(true);

  // 測るのはスクロール (読み手の操作か、保持・着地の書き込み) が起きた時だけ。
  // 内容や位置 (URL) が変わっただけでは測らない: 追記で伸びた後の位置で測ると、
  // 最下部に居た読み手が伸びた分だけ「離れた」ことになって追従しない。位置が
  // 変わった直後に測ると、着地より先に「自分で最下部へ来た」と判定して位置を
  // 外す。どちらも読み手は動いていないので、最後のスクロールで測った値が正しい。
  // 渡す先は Effect Event に置き、それ自体の変化では listener を付け直さない。
  const reportMeasured = useEffectEvent((scroller: HTMLElement, nearBottom: boolean) =>
    onScrollMeasured(scroller, nearBottom),
  );
  const reportUserScrollIntent = useEffectEvent(() => onUserScrollIntent());
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const measure = () => {
      const top = scrollHold.movingTo() ?? scroller.scrollTop;
      const distance = scroller.scrollHeight - top - scroller.clientHeight;
      nearBottomRef.current = distance < NEAR_BOTTOM_PX;
      reportMeasured(scroller, nearBottomRef.current);
    };
    let ticking = false;
    const onScroll = () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        measure();
        ticking = false;
      });
    };
    // 読み手自身のスクロール操作だけを拾う (programmatic scroll はこれらの
    // イベントを発火しない)。組は保持が手放す判定と同じ (USER_SCROLL_EVENTS)。
    // バルーンのクリックやタップでも発火するが、click は pointerdown の後なので、
    // クリックでの位置の選択が数え直しを最後に効かせる。
    const onIntent = () => reportUserScrollIntent();
    scroller.addEventListener("scroll", onScroll, { passive: true });
    for (const type of USER_SCROLL_EVENTS) {
      scroller.addEventListener(type, onIntent, { passive: true });
    }
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      for (const type of USER_SCROLL_EVENTS) scroller.removeEventListener(type, onIntent);
    };
    // content は listener を付けるきっかけとしてだけ deps に入れる (中身は
    // 読まない)。読み込み中は scroller が描かれていないので、読み込みが届いて
    // 内容が変わった時にここで初めて listener が付く。
  }, [content, scrollRef, scrollHold]);

  // 追記と末尾の表示の変化で末尾へ寄せるのは、位置を張っておらず、読み手が
  // 最下部付近に居て、smooth で動いている途中でない時だけ。
  const followIfNearBottom = () => {
    if (atHead && nearBottomRef.current && scrollHold.movingTo() === null) {
      scrollHold.toBottom();
    }
  };

  // 反応するのは sid と end の変化だけ。位置・最下部付近かは、変わった瞬間の
  // 値を読むだけなので Effect Event に置く。前回の印との比較で、セッションに
  // 入った (mount を含む) ことと、tail が伸びたことを 1 つの effect で見分ける。
  const markRef = useRef<EndMark | null>(null);
  const onEndChange = useEffectEvent((sidNow: string, endNow: number) => {
    const change = classifyEndChange(markRef.current, sidNow, endNow);
    markRef.current = { sid: sidNow, end: endNow };
    switch (change) {
      case "entered":
        // 前セッションの読書位置を引き継がない。cache がすでに埋まった状態
        // (再訪) で開いた時は end が伸びないため、ここで末尾へ寄せる。
        nearBottomRef.current = atHead;
        if (atHead) scrollHold.toBottom();
        return;
      case "initial-load":
        if (atHead) scrollHold.toBottom();
        return;
      case "appended":
        followIfNearBottom();
        return;
      case "shrank":
      case "unchanged":
        return;
    }
  });
  useEffect(() => onEndChange(sid, end), [sid, end]);

  // 末尾の表示の形が変わった時。layout effect で、伸びた後の最初の描画の前に
  // 一瞬で寄せる。開いた時 (mount) の値は変化として数えない (開いた時の寄せが
  // ある)。
  const endShapeRef = useRef(endShape);
  const onEndShapeChange = useEffectEvent(() => followIfNearBottom());
  useLayoutEffect(() => {
    if (Object.is(endShapeRef.current, endShape)) return;
    endShapeRef.current = endShape;
    onEndShapeChange();
  }, [endShape]);

  const wasVisibleRef = useRef(visible);
  useEffect(() => {
    const becameVisible = visible && !wasVisibleRef.current;
    wasVisibleRef.current = visible;
    if (!becameVisible || !atHead) return;
    scrollHold.toBottom();
  }, [visible, atHead, scrollHold]);

  const resumeFollowing = () => {
    nearBottomRef.current = true;
    scrollHold.toBottom();
  };
  return { resumeFollowing };
}
