"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.findDuplicates = findDuplicates;
function findDuplicates(items) {
    const duplicates = [];
    for (let i = 0; i < items.length; i++) {
        for (let j = i + 1; j < items.length; j++) {
            if (items[i] === items[j] && !duplicates.includes(items[i])) {
                duplicates.push(items[i]);
            }
        }
    }
    return duplicates;
}
//# sourceMappingURL=search.js.map