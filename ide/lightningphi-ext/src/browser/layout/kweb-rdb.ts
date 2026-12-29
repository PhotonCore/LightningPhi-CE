/**
 * Show in Layout 带来的时序路径报告（sta_<类型>_<名次>.lyrdb，只有一个类别）：打开后直接选中类别和全部条目画出标记，
 * 不用在 RDB 页手动点（ 第 1 条）。DRC / LVS 报告照旧手动选。
 */
export const isPathReport = (rdb: string | undefined): boolean => /(^|\/)sta_[a-z]+_\d+\.lyrdb$/.test(rdb ?? '');

/** 注入 kweb 页面的脚本：类别、条目都是 websocket 消息到了才有，所以轮询等；最多 60 s。用到的函数与元素来自 kweb 的 viewer.js */
export const SELECT_PATH_SCRIPT = `(function () {
    var asked = false, ticks = 0;
    var timer = setInterval(function () {
        var cats = document.getElementById("rdbCategoryOptions"), items = document.getElementById("rdbItems");
        if (++ticks > 600) { clearInterval(timer); return; }
        if (!cats || !items || !cats.options.length) { return; }
        if (!asked) {
            asked = true;
            cats.selectedIndex = 0;
            document.getElementById("rdbCategory").value = cats.options[0].text;
            sendRdbCategoryAndCell();
            document.getElementById("rdb-tab").click();
        } else if (items.options.length) {
            clearInterval(timer);
            for (var i = 0; i < items.options.length; i++) { items.options[i].selected = true; }
            requestItemDrawings();
        }
    }, 100);
})();`;
