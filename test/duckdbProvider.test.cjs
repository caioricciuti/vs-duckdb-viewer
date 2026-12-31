const assert = require("node:assert/strict");
const { mkdtemp, rm, writeFile } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { DuckDBInstance } = require("@duckdb/node-api");
const { DuckDBProvider } = require("../dist/test/duckdbProvider.js");

function sqlString(value) {
  return `'${value.replace(/'/g, "''")}'`;
}

async function temporaryDirectory(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "duckdb-viewer-test-"));
  const providers = [];
  t.after(async () => {
    for (const provider of providers) provider.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    dir,
    async openProvider(filePath) {
      const provider = new DuckDBProvider(filePath);
      providers.push(provider);
      await provider.connect();
      return provider;
    },
  };
}

async function useDatabase(filePath, action) {
  const instance = await DuckDBInstance.create(filePath);
  try {
    const connection = await instance.connect();
    try {
      await action(connection);
    } finally {
      connection.disconnectSync();
    }
  } finally {
    instance.closeSync();
  }
}

test("opens a database read-only and discovers its schema", async (t) => {
  const { dir, openProvider } = await temporaryDirectory(t);
  const file = path.join(dir, "sample.duckdb");
  await useDatabase(file, async (conn) => {
    await conn.run("CREATE TABLE items (id INTEGER, name VARCHAR)");
    await conn.run("INSERT INTO items VALUES (1, 'one'), (2, 'two')");
  });

  const provider = await openProvider(file);
  assert.equal(provider.canAttachFiles, false);
  assert.deepEqual((await provider.getSchema()).tables, [{
    name: "items",
    rowCount: 2,
    columns: [
      { name: "id", type: "INTEGER" },
      { name: "name", type: "VARCHAR" },
    ],
  }]);
  assert.deepEqual((await provider.runQuery("SELECT * FROM items ORDER BY id")).rows, [
    [1, "one"],
    [2, "two"],
  ]);
  await assert.rejects(provider.runQuery("INSERT INTO items VALUES (3, 'three')"), /read.only/i);
  await assert.rejects(provider.attachFile("unused.csv", "unused"), /only supported/i);
});

test("loads supported data files as a data view", async (t) => {
  const { dir, openProvider } = await temporaryDirectory(t);
  const csv = path.join(dir, "sample's.csv");
  const parquet = path.join(dir, "sample.parquet");
  const json = path.join(dir, "sample.json");
  const jsonl = path.join(dir, "sample.jsonl");
  const ndjson = path.join(dir, "sample.ndjson");
  const records = [{ id: 1, name: "one" }, { id: 2, name: "two" }];
  const lines = records.map((record) => JSON.stringify(record)).join("\n");
  await writeFile(csv, "id,name\n1,one\n2,two\n");
  await writeFile(json, JSON.stringify(records));
  await writeFile(jsonl, lines + "\n");
  await writeFile(ndjson, lines + "\n");
  await useDatabase(":memory:", (conn) =>
    conn.run(`COPY (SELECT * FROM read_csv_auto(${sqlString(csv)})) TO ${sqlString(parquet)} (FORMAT PARQUET)`)
  );

  for (const file of [csv, parquet, json, jsonl, ndjson]) {
    await t.test(path.extname(file), async () => {
      const provider = await openProvider(file);
      assert.equal(provider.canAttachFiles, true);
      const schema = await provider.getSchema();
      assert.equal(schema.tables[0].name, "data");
      assert.equal(schema.tables[0].rowCount, 2);
      assert.deepEqual((await provider.runQuery("SELECT id, name FROM data ORDER BY id")).rows, [
        [1, "one"],
        [2, "two"],
      ]);
    });
  }
});

test("attaches a second data file for joins and refreshes the schema", async (t) => {
  const { dir, openProvider } = await temporaryDirectory(t);
  const csv = path.join(dir, "people.csv");
  const json = path.join(dir, "scores's.json");
  await writeFile(csv, "id,name\n1,Ada\n2,Lin\n");
  await writeFile(json, JSON.stringify([{ id: 1, score: 9 }, { id: 2, score: 7 }]));

  const provider = await openProvider(csv);
  await provider.attachFile(json, "scores");
  assert.deepEqual((await provider.getSchema()).tables.map((table) => table.name), ["data", "scores"]);
  const result = await provider.runQuery(
    "SELECT data.name, scores.score FROM data JOIN scores USING (id) ORDER BY data.id"
  );
  assert.deepEqual(result.rows, [["Ada", 9], ["Lin", 7]]);
});

test("paginates and sorts a table using its total row count", async (t) => {
  const { dir, openProvider } = await temporaryDirectory(t);
  const file = path.join(dir, "pages.duckdb");
  await useDatabase(file, (conn) =>
    conn.run("CREATE TABLE items AS SELECT i::INTEGER AS id FROM range(205) AS t(i)")
  );

  const provider = await openProvider(file);
  const first = await provider.getTableData("items", 0, "id", "ASC");
  const second = await provider.getTableData("items", 1, "id", "ASC");
  const last = await provider.getTableData("items", 2, "id", "DESC");
  assert.equal(first.totalRows, 205);
  assert.deepEqual(first.rows.map((row) => row[0]), Array.from({ length: 100 }, (_, i) => i));
  assert.deepEqual(second.rows.map((row) => row[0]), Array.from({ length: 100 }, (_, i) => i + 100));
  assert.equal(last.totalRows, 205);
  assert.deepEqual(last.rows, [[4], [3], [2], [1], [0]]);
});

test("converts DuckDB values to webview-safe results", async (t) => {
  const { dir, openProvider } = await temporaryDirectory(t);
  const file = path.join(dir, "data.csv");
  await writeFile(file, "id\n1\n");
  const provider = await openProvider(file);
  const result = await provider.runQuery(`
    SELECT 42::BIGINT AS safe, 9007199254740993::BIGINT AS large,
      DATE '2024-01-02' AS day, TIMESTAMP '2024-01-02 03:04:05' AS moment,
      '{"a":1}'::JSON AS json_value, [1, 2] AS list_value,
      {'a': 42} AS struct_value, 12.34::DECIMAL(10,2) AS decimal_value,
      NULL AS null_value
  `);
  assert.equal(result.totalRows, 1);
  assert.deepEqual(result.columns.map((column) => column.name), [
    "safe", "large", "day", "moment", "json_value", "list_value", "struct_value",
    "decimal_value", "null_value",
  ]);
  assert.deepEqual(result.rows, [[
    42, "9007199254740993", "2024-01-02T00:00:00.000Z",
    "2024-01-02T03:04:05.000Z", '{"a":1}', "1,2", "[object Object]", 12.34, null,
  ]]);
  assert.doesNotThrow(() => JSON.stringify(result));
});

test("exports query results to CSV, Parquet, and JSON", async (t) => {
  const { dir, openProvider } = await temporaryDirectory(t);
  const source = path.join(dir, "source.csv");
  await writeFile(source, "id,name\n1,one\n2,two\n");
  const provider = await openProvider(source);

  for (const format of ["csv", "parquet", "json"]) {
    await t.test(format, async () => {
      const file = path.join(dir, `export's.${format}`);
      await provider.runQuery(
        `COPY (SELECT id, name FROM data WHERE id = 2) TO ${sqlString(file)} (FORMAT '${format}')`
      );
      const exported = await openProvider(file);
      assert.deepEqual((await exported.runQuery("SELECT id, name FROM data")).rows, [[2, "two"]]);
    });
  }
});
