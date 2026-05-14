"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.processItems = processItems;
function processItems(items) {
    for (let i = 0; i < items.length; i++) {
        items[i] = items[i].toUpperCase();
    }
    return items;
}
//# sourceMappingURL=utils.js.map