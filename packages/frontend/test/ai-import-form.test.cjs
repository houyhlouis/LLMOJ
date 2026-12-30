// Run with: node --test packages/frontend/test/ai-import-form.test.cjs
// F29: the import form's sources are explicit (a statement file, typed notes, a photo, an archive),
// a replacement that can't be used doesn't take away the last usable one, and the request has exactly what is shown.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { componentHarness } = require("./helpers/component-harness.cjs");

const plain = value => JSON.parse(JSON.stringify(value));
class FakeFile {
  constructor(parts, name, options = {}) {
    Object.assign(this, { parts, name, type: options.type ?? "", size: options.size ?? 100 });
  }
}

function importForm({ uploads = [], started = [], judges = [] } = {}) {
  const readings = [];
  const h = componentHarness("pages/ai/AiImportPage.tsx", {
    component: "AiImportPage",
    window: { addEventListener() {}, removeEventListener() {} },
    globals: { File: FakeFile, AbortController },
    deps: {
      "@/utils/formatFileSize": { __esModule: true, default: size => `${size} B` },
      "@/utils/readBrowserFile": {
        readBrowserFile: async (file, kind) => {
          readings.push({ name: file.name, kind });
          if (file.unreadable) throw new Error("NotReadableError");
          if (kind === "text") return file.text;
          if (kind === "dataURL") return `data:${file.type};base64,AAAA`;
          return new Uint8Array([1, 2, 3]).buffer;
        }
      },
      "./api": {
        aiText: (zh, en) => en,
        uploadAiAttachment: async file => {
          uploads.push(file.name);
          return `token-of-${file.name}`;
        }
      },
      "./AiJobs": { __esModule: true, default: { name: "AiJobs" } },
      "./AiAuthoringFields": { __esModule: true, default: { name: "AiAuthoringFields" } },
      "./AiAuthoringReview": { __esModule: true, default: { name: "AiAuthoringReview" } },
      "./AiStartOptions": { defaultStartOptions: {}, labelledBy: id => ({ id }) },
      // What becomes of the material has browser tests (ai-import-browser.test.cjs)
      "./authoring": {
        METADATA_STEPS: ["source", "translate", "tags", "difficulty"],
        authoringFields: () => ({}),
        useAuthoring: () => ({
          ...{ view: null, phase: "", error: null, discard() {} },
          preview: async body => started.push({ body })
        })
      },
      // Its texts have tests of their own (ai-url-import.test.cjs)
      "./urlImport": {
        judgeNames: () => "AtCoder",
        urlExample: () => "https://judge.example/1",
        urlJudges: () => judges
      },
      "@/utils/hooks": { Link: { name: "Link" }, useNavigationChecked: () => ({ navigate() {} }) }
    }
  });
  const control = id => h.find("Form.Input", props => props.id === id);
  const choose = async (id, file) => {
    control(id).props.onChange({ currentTarget: { files: file ? [file] : [], value: "C:\\fakepath" } });
    for (let round = 0; round < 4; round++) await h.settle();
  };
  const textarea = () => h.find("Form.TextArea");
  const inputList = () => h.all(node => node.type?.name === "InputList")[0].props;
  const error = () => h.all(node => node.type?.name === "Message" && node.props.negative)[0]?.props.content;
  const start = () => h.all(node => node.type?.name === "Button" && node.props.primary)[0];
  return { h, choose, textarea, inputList, error, start, readings, uploads, started };
}

const textFile = (name, text) =>
  Object.assign(new FakeFile([], name, { type: "text/markdown", size: text.length }), { text });
const photo = name => Object.assign(new FakeFile([], name, { type: "image/jpeg", size: 2000 }), {});
const zip = (name, size = 1000) => new FakeFile([], name, { type: "application/zip", size });

test("F29: a photo replaces the statement a text file gave, so its stale file-I/O hint can't shape the job", async () => {
  const form = importForm();
  await form.h.settle();
  await form.choose("ai-import-statement", textFile("old.md", "fileio: old\n\nOld statement"));
  assert.equal(form.textarea().props.value, "fileio: old\n\nOld statement");
  assert.equal(form.inputList().textFile.name, "old.md");
  await form.choose("ai-import-statement", photo("new.jpg"));
  assert.equal(form.textarea().props.value, "", "the file's text went with it");
  assert.equal(form.inputList().photo.name, "new.jpg");
  await form.start().props.onClick();
  await form.h.settle();
  const { body } = form.started[0];
  assert.equal(body.markdown, undefined);
  assert.equal(body.image, "data:image/jpeg;base64,AAAA");
});

test("F29: typed notes stay with a photo, and the request has both", async () => {
  const form = importForm();
  await form.h.settle();
  form.textarea().props.onChange(null, { value: "time limit: 2 s" });
  await form.h.settle();
  await form.choose("ai-import-statement", photo("statement.jpg"));
  assert.equal(form.textarea().props.value, "time limit: 2 s");
  const inputs = form.inputList();
  assert.equal(inputs.photo.name, "statement.jpg");
  assert.equal(inputs.textFile, null, "the notes are typed, not a file");
  await form.start().props.onClick();
  await form.h.settle();
  assert.equal(form.started[0].body.markdown, "time limit: 2 s");
  assert.equal(form.started[0].body.image, "data:image/jpeg;base64,AAAA");
});

test("F29: a text file's content that was edited stays (as edited text, shown as such) when a photo is chosen", async () => {
  const form = importForm();
  await form.h.settle();
  await form.choose("ai-import-statement", textFile("statement.md", "original"));
  form.textarea().props.onChange(null, { value: "original, corrected" });
  await form.h.settle();
  await form.choose("ai-import-statement", photo("extra.jpg"));
  assert.equal(form.textarea().props.value, "original, corrected");
  assert.equal(form.inputList().textFile, null, "from here on it is typed text, shown as the person's notes");
});

test("F29: a text file replaces a photo, and removing a source removes only it", async () => {
  const form = importForm();
  await form.h.settle();
  await form.choose("ai-import-statement", photo("statement.jpg"));
  await form.choose("ai-import-statement", textFile("later.md", "Later"));
  assert.equal(form.inputList().photo, null);
  assert.equal(form.inputList().textFile.name, "later.md");
  form.inputList().onRemoveText();
  await form.h.settle();
  assert.equal(form.textarea().props.value, "");
  assert.equal(form.inputList().textFile, null);
  await form.choose("ai-import-statement", photo("again.jpg"));
  form.inputList().onRemovePhoto();
  await form.h.settle();
  assert.equal(form.inputList().photo, null);
});

test("F29: a replacement archive that can't be used keeps the last usable one (and its upload)", async () => {
  const uploads = [];
  const form = importForm({ uploads });
  await form.h.settle();
  form.textarea().props.onChange(null, { value: "statement" });
  await form.h.settle();
  await form.choose("ai-import-attachment", zip("answer.zip"));
  assert.equal(form.inputList().attachment.name, "answer.zip");

  // Wrong type, too large, unreadable, and a cancelled chooser: the attachment stays
  await form.choose("ai-import-attachment", new FakeFile([], "answer.rar"));
  assert.ok(form.error());
  assert.equal(form.inputList().attachment.name, "answer.zip");
  await form.choose("ai-import-attachment", zip("huge.zip", 64 * 1024 * 1024 + 1));
  assert.equal(form.inputList().attachment.name, "answer.zip");
  await form.choose("ai-import-attachment", Object.assign(zip("unreadable.zip"), { unreadable: true }));
  assert.ok(form.error());
  assert.equal(form.inputList().attachment.name, "answer.zip");
  await form.choose("ai-import-attachment", null);
  assert.equal(form.inputList().attachment.name, "answer.zip");

  await form.start().props.onClick();
  await form.h.settle();
  assert.deepEqual(uploads, ["answer.zip"], "only the usable archive is uploaded");
  assert.equal(form.started[0].body.attachmentToken, "token-of-answer.zip");
});

test("F29: a valid replacement archive replaces it, and removing it leaves the request without an attachment", async () => {
  const uploads = [];
  const form = importForm({ uploads });
  await form.h.settle();
  form.textarea().props.onChange(null, { value: "statement" });
  await form.h.settle();
  await form.choose("ai-import-attachment", zip("first.zip"));
  await form.choose("ai-import-attachment", zip("second.zip"));
  assert.equal(form.inputList().attachment.name, "second.zip");
  form.inputList().onRemoveAttachment();
  await form.h.settle();
  await form.start().props.onClick();
  await form.h.settle();
  assert.deepEqual(uploads, []);
  assert.equal("attachmentToken" in plain(form.started[0].body), false);
});

test("F29: choosing nothing keeps everything, and the start button needs a statement or a photo", async () => {
  const form = importForm();
  await form.h.settle();
  assert.equal(form.start().props.disabled, true);
  form.textarea().props.onChange(null, { value: "statement" });
  await form.h.settle();
  assert.equal(form.start().props.disabled, false);
  form.textarea().props.onChange(null, { value: "" });
  await form.h.settle();
  await form.choose("ai-import-statement", photo("statement.jpg"));
  assert.equal(form.start().props.disabled, false, "a photo alone is a statement");
});

const sources = form => form.h.all(node => node.type === "input" && node.props.name === "ai-source");
const pick = async (form, index) => {
  sources(form)[index].props.onChange();
  await form.h.settle();
};

test("a link is sent only when it's asked for, and nothing of the other sources goes with it", async () => {
  const form = importForm({ judges: ["atcoder"] });
  form.textarea().props.onChange({}, { value: "A statement of my own" });
  await form.choose("ai-import-statement", photo("page.jpg"));
  await form.choose("ai-import-attachment", zip("files.zip"));
  assert.equal(sources(form).length, 3);
  await pick(form, 1);
  const field = () => form.h.find("Form.Input", props => props.id === "ai-import-url").props;
  assert.equal(form.start().props.disabled, true, "nothing to check yet");
  for (const value of ["http://judge.example/1", "judge.example/1", "https://"]) {
    field().onChange({}, { value });
    await form.h.settle();
    assert.equal(form.start().props.disabled, true, value);
  }
  field().onChange({}, { value: " https://judge.example/1 " });
  await form.h.settle();
  assert.deepEqual(form.started, [], "writing and pasting make no request");
  form.start().props.onClick();
  await form.h.settle();
  assert.deepEqual(plain(form.started), [{ body: { problemUrl: "https://judge.example/1" } }]);
  assert.deepEqual(form.uploads, []);
  // The other source is still what it was
  await pick(form, 0);
  assert.equal(form.textarea().props.value, "A statement of my own");
  assert.equal(form.inputList().photo.name, "page.jpg");
  assert.equal(form.started.length, 1);
});

test("the keyboard's Enter asks for the preview of a link, once", async () => {
  const form = importForm({ judges: ["atcoder"] });
  await pick(form, 1);
  const field = () => form.h.find("Form.Input", props => props.id === "ai-import-url").props;
  field().onKeyDown({ key: "Enter" });
  field().onChange({}, { value: "https://judge.example/1" });
  await form.h.settle();
  field().onKeyDown({ key: "a" });
  assert.deepEqual(form.started, []);
  field().onKeyDown({ key: "Enter" });
  field().onKeyDown({ key: "Enter" });
  await form.h.settle();
  assert.equal(form.started.length, 1);
});

test("a site that has enabled no judge doesn't offer links", async () => {
  assert.equal(sources(importForm()).length, 2);
});
