/**
 * dsh-cache-prewarm —— 触发端（Client 半边）
 *
 * 挂在输入框工具行上（不占地方，渲染 null），只负责在「他要说话了」的那一刻
 * 给 Host 发一次捂热请求：
 *   - 页面重新可见（切回标签页 / App）
 *   - 输入框拿到焦点
 *   - 真的开始敲键盘
 * 60 秒内只发一次，Host 那边还有自己的间隔和忙碌判定，双保险。
 *
 * @module dsh-cache-prewarm/client
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-cache-prewarm',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** Host 半边的路由。 */
    const ROUTE = '/api/local/dsh-cache-prewarm/warm';

    /** 两次触发的最小间隔（毫秒），和服务端 minGapMs 对齐。 */
    const MIN_GAP_MS = 60000;

    /**
     * 什么都不渲染，只挂监听。
     * @param props - 槽位 props，带当前会话的 sessionId。
     * @returns null。
     */
    function WarmWatcher(props) {
      const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : '';

      React.useEffect(() => {
        if (sessionId === '') return undefined;

        let lastSent = 0;
        let timer = null;

        const fire = () => {
          const now = Date.now();
          if (now - lastSent < MIN_GAP_MS) return;
          lastSent = now;
          fetch(ROUTE, {
            method: 'POST',
            credentials: 'include',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId }),
          }).catch(() => {});
        };

        const later = (ms) => {
          if (timer !== null) clearTimeout(timer);
          timer = setTimeout(fire, ms);
        };

        const onVisibility = () => {
          if (document.visibilityState === 'visible') later(200);
        };

        const onFocusIn = (event) => {
          const target = event.target;
          const typing = target instanceof Element
            && (target.tagName === 'TEXTAREA' || target.isContentEditable === true);
          if (typing) later(300);
        };

        const onKeydown = (event) => {
          if (event.isTrusted !== true) return;
          later(800);
        };

        document.addEventListener('visibilitychange', onVisibility, true);
        document.addEventListener('focusin', onFocusIn, true);
        document.addEventListener('keydown', onKeydown, true);
        if (document.visibilityState === 'visible') later(1000);

        return () => {
          document.removeEventListener('visibilitychange', onVisibility, true);
          document.removeEventListener('focusin', onFocusIn, true);
          document.removeEventListener('keydown', onKeydown, true);
          if (timer !== null) clearTimeout(timer);
        };
      }, [sessionId]);

      return null;
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.left', () =>
          ctx.slots.register(
            {
              name: 'conversation.input.left',
              id: 'cache-prewarm',
              order: 60,
            },
            WarmWatcher,
          ),
        );
      },
    };
  },
});
