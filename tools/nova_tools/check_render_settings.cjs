const fs = require("node:fs");
const modulePath = process.argv[2];
let text = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => text += chunk);
process.stdin.on("end", () => {
    try {
        const rules = require(modulePath);
        const spec = JSON.parse(text);
        const render = spec && typeof spec === "object" && !Array.isArray(spec) ? spec.render : undefined;
        const issues = render && typeof render === "object" && !Array.isArray(render) ? rules.projectErrors(render) : [];
        process.stdout.write(JSON.stringify(issues));
    } catch (error) {
        process.stderr.write(String(error && error.stack || error));
        process.exitCode = 1;
    }
});
