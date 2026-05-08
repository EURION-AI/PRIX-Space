"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.Inputs = void 0;
class Inputs {
    systemMessage;
    title;
    description;
    rawSummary;
    shortSummary;
    filename;
    fileContent;
    fileDiff;
    patches;
    diff;
    commentChain;
    comment;
    suggestion;
    error;
<<<<<<< HEAD
    staticAnalysis;
    issues;
    constructor(systemMessage, title, description, rawSummary, shortSummary, filename, fileContent, fileDiff, patches, diff, commentChain, comment, suggestion, error, staticAnalysis, issues) {
=======
    issues;
    constructor(systemMessage = '', title = 'no title provided', description = 'no description provided', rawSummary = '', shortSummary = '', filename = '', fileContent = 'file contents cannot be provided', fileDiff = 'file diff cannot be provided', issues = '', patches = '', diff = 'no diff', commentChain = 'no other comments on this patch', comment = 'no comment provided', suggestion = '', error = '') {
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
        this.systemMessage = systemMessage;
        this.title = title;
        this.description = description;
        this.rawSummary = rawSummary;
        this.shortSummary = shortSummary;
        this.filename = filename;
        this.fileContent = fileContent;
        this.fileDiff = fileDiff;
<<<<<<< HEAD
=======
        this.issues = issues;
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
        this.patches = patches;
        this.diff = diff;
        this.commentChain = commentChain;
        this.comment = comment;
        this.suggestion = suggestion;
        this.error = error;
<<<<<<< HEAD
        this.staticAnalysis = staticAnalysis;
        this.issues = issues;
    }
    clone() {
        return new Inputs(this.systemMessage, this.title, this.description, this.rawSummary, this.shortSummary, this.filename, this.fileContent, this.fileDiff, this.patches, this.diff, this.commentChain, this.comment, this.suggestion, this.error, this.staticAnalysis, this.issues);
=======
    }
    clone() {
        return new Inputs(this.systemMessage, this.title, this.description, this.rawSummary, this.shortSummary, this.filename, this.fileContent, this.fileDiff, this.patches, this.diff, this.commentChain, this.comment, this.suggestion, this.error);
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
    }
    render(content) {
        if (!content) {
            return '';
        }
        if (this.systemMessage) {
            content = content.replace('$system_message', this.systemMessage);
        }
        if (this.title) {
            content = content.replace('$title', this.title);
        }
        if (this.description) {
            content = content.replace('$description', this.description);
        }
        if (this.rawSummary) {
            content = content.replace('$raw_summary', this.rawSummary);
        }
        if (this.shortSummary) {
            content = content.replace('$short_summary', this.shortSummary);
        }
        if (this.filename) {
            content = content.replace('$filename', this.filename);
        }
        if (this.fileContent) {
            content = content.replace('$file_content', this.fileContent);
        }
        if (this.fileDiff) {
            content = content.replace('$file_diff', this.fileDiff);
        }
        if (this.patches) {
            content = content.replace('$patches', this.patches);
        }
        if (this.diff) {
            content = content.replace('$diff', this.diff);
        }
        if (this.commentChain) {
            content = content.replace('$comment_chain', this.commentChain);
        }
        if (this.comment) {
            content = content.replace('$comment', this.comment);
        }
        if (this.suggestion) {
            content = content.replace('$suggestion', this.suggestion);
        }
        if (this.error) {
            content = content.replace('$error', this.error);
        }
<<<<<<< HEAD
        if (this.staticAnalysis) {
            content = content.replace('$static_analysis', this.staticAnalysis);
        }
=======
>>>>>>> 4c7123edda2afc6e455bd52ae72f25ba0cff7ddb
        return content;
    }
}
exports.Inputs = Inputs;
//# sourceMappingURL=inputs.js.map