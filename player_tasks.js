// Shared coordination for operations that mutate the active player.
(function () {
  function createQueue(onBusyChange = () => {}) {
    let tail = Promise.resolve();
    let pending = 0;
    return {
      get busy() { return pending > 0; },
      run(task) {
        if (pending++ === 0) onBusyChange(true);
        const result = tail.then(task);
        tail = result.catch(() => {}).finally(() => {
          if (--pending === 0) onBusyChange(false);
        });
        return result;
      },
    };
  }

  function shortcut(event) {
    if (event.defaultPrevented || event.repeat || event.isComposing ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null;
    const target = event.target;
    if (target?.isContentEditable || target?.closest?.('input, textarea, select, button, [contenteditable]')) return null;
    return ({ ' ': 'btnPlay', s: 'btnStop', ArrowLeft: 'btnPrev', ArrowRight: 'btnNext' })[event.key] || null;
  }

  window.PlayerTasks = { createQueue, shortcut };
})();
