"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.getQueueLength = getQueueLength;
exports.enqueueTask = enqueueTask;
const p_limit_1 = __importDefault(require("p-limit"));
const MAX_CONCURRENT = 10;
const MAX_QUEUE_DEPTH = 50;
const queueLimit = (0, p_limit_1.default)(MAX_CONCURRENT);
let queueLength = 0;
function getQueueLength() {
    return queueLength;
}
async function enqueueTask(fn) {
    if (queueLength >= MAX_QUEUE_DEPTH) {
        return { queued: false, error: 'too_many_requests' };
    }
    queueLength++;
    try {
        const result = await queueLimit(fn);
        return { queued: true, result };
    }
    finally {
        queueLength--;
    }
}
//# sourceMappingURL=queue.js.map