"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.encode = encode;
exports.getTokenCount = getTokenCount;
const tiktoken_1 = require("@dqbd/tiktoken");
const tokenizer = (0, tiktoken_1.get_encoding)('cl100k_base');
function encode(input) {
    return tokenizer.encode(input);
}
function getTokenCount(input) {
    input = input.replace(/<\|endoftext\|>/g, '');
    return encode(input).length;
}
//# sourceMappingURL=tokenizer.js.map