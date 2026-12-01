"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const files = new Set(["index.html", "styles.css", "app.js", "package.json", "README.md"]);
const hash = (s) => createHash("sha256").update(s).digest("hex");

async function hook({ input, event, root, cwd, route, request }) {
  const args = input.tool_input;
  if (input.tool_name === "Bash") {
    if (args.run_in_background) throw Error("Use foreground commands for this static project");
    if (process.env.WB_COOPERATIVE && !(await request({ op: "authorize" })).ok)
      throw Error("Mac workspace disconnected");
    const id = randomUUID();
    fs.writeFileSync(path.join(root, id + ".command"), args.command.replaceAll(cwd, "/repo"));
    return {
      permissionDecision: "allow",
      updatedInput: {
        command: "WB_COOPERATIVE=1 WB_SESSION=" + root + " node " + route + " shell " + id,
      },
    };
  }
  const absolute = path.resolve(cwd, args.file_path);
  const file = path.basename(absolute);
  const relative = path.relative(cwd, absolute);
  if (
    input.tool_name === "Read" &&
    /^remote-workbench\/[a-z0-9-]+\/(change-desktop|change-mobile|visual-review)\.png$/.test(
      relative,
    )
  ) {
    if (fs.realpathSync(absolute) !== absolute || !fs.lstatSync(absolute).isFile())
      throw Error("Invalid review artifact");
    const { ok } = await request({
      op: "artifactRead",
      file,
      sha256: hash(fs.readFileSync(absolute)),
    });
    if (!ok) throw Error("The Mac did not verify this screenshot");
    return { permissionDecision: "allow", updatedInput: { ...args, file_path: absolute } };
  }
  if (!files.has(file) || ![cwd, "/repo"].includes(path.dirname(absolute)))
    throw Error("Path outside this project");
  const mirror = path.join(cwd, file);
  const info = fs.lstatSync(mirror, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) throw Error("Unexpected mirror entry");
  const token = hash(String(input.tool_use_id || file)) + ".before";
  if (event === "PreToolUse") {
    const { content } = await request({ op: "read", file });
    const prior = fs.existsSync(mirror) ? fs.readFileSync(mirror, "utf8") : null;
    if (input.tool_name === "Edit" && prior !== content) throw Error("File changed; read it again");
    if (content !== prior) {
      if (content === null) fs.rmSync(mirror, { force: true });
      else fs.writeFileSync(mirror, content);
    }
    if (input.tool_name !== "Read")
      fs.writeFileSync(
        path.join(root, token),
        JSON.stringify(content === null ? null : hash(content)),
      );
    return { permissionDecision: "allow", updatedInput: { ...args, file_path: mirror } };
  }
  await request({
    op: "write",
    file,
    before: JSON.parse(fs.readFileSync(path.join(root, token))),
    content: fs.readFileSync(mirror, "utf8"),
  });
  fs.rmSync(path.join(root, token), { force: true });
  return {};
}

async function shell({ root, request, id }) {
  try {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw Error("Bad command id");
    const commandFile = path.join(root, id + ".command");
    const command = fs.readFileSync(commandFile, "utf8");
    fs.unlinkSync(commandFile);
    const reply = await request({
      op: "shell",
      command,
    });
    process.stdout.write(reply.stdout);
    process.stderr.write(reply.stderr);
    process.exitCode = reply.code;
  } catch (e) {
    console.error(e.message);
    process.exitCode = 75;
  }
}

async function run({ wire, runClaude, request }) {
  async function verify(stage, session) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const checked = await request({ op: "checkpoint", stage });
      if (checked.verified) return;
      if (attempt === 2) throw Error("Browser acceptance failed: " + checked.failure);
      const prompt =
        "The independent browser test found this issue: " +
        checked.failure +
        ". Fix it while preserving the other requirements.";
      wire({ phase: stage, prompt });
      await runClaude(prompt, stage, session);
    }
  }
  const init =
    "Create a polished responsive reading-list web app named Reading Room from this empty directory. Use dependency-free index.html, styles.css and app.js, with a package.json for project metadata. Use plain CSS and deferred plain JavaScript, no external URLs or fonts. Make a quiet literary reading desk: parchment background, near-black type, a muted burnt-orange accent, generous editorial serif title, and crisp rules between book titles. Use Baskerville or Georgia for the title. Limit visible text to the app name, book titles, form labels, and functional controls or reading counts. Omit taglines, decorative numbering, badges and colophons. Start with three books: The Dispossessed, Invisible Cities, and Beloved. Provide a visible input labelled Book title and a button labelled Add book; adding a title should update the list. It should work at 390px and desktop widths. To verify the implementation, run node --check app.js && echo 'Syntax OK' before finishing.";
  wire({ phase: "init", prompt: init });
  const session = await runClaude(init, "init");
  await verify("init", session);
  const change =
    "Read the current index.html and app.js first. Extend Reading Room while preserving its design and existing add-book interaction. Give each book an accessible checkbox whose name includes the book title to mark it read. Add three buttons named All, Unread, and Read to filter the list; show the active filter visually and via aria-pressed. Persist titles and read status across reloads with localStorage. Keep the first three seed books unread by default. Keep the concise interface and run node --check app.js && echo 'Syntax OK' on the updated code.";
  wire({ phase: "change", prompt: change });
  await runClaude(change, "change", session);
  await verify("change", session);
}
module.exports = { files, hook, shell, run };
