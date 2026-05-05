"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getUserById = getUserById;
const database_1 = require("./database");
function getUserById(id) {
    return (0, database_1.query)(`SELECT * FROM users WHERE id = ${id}`);
}
//# sourceMappingURL=db.js.map