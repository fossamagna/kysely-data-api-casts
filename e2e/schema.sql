-- e2e のスキーマ。Data API の ExecuteStatement で、";" で終わる文を 1 つずつ流す。
DROP TABLE IF EXISTS tags;
DROP TABLE IF EXISTS items;
DROP TYPE IF EXISTS mood;
CREATE TYPE mood AS ENUM ('happy', 'sad');
CREATE TABLE items (
  id int4 PRIMARY KEY,
  c_uuid uuid,
  c_timestamptz timestamptz,
  c_timestamp timestamp,
  c_date date,
  c_time time,
  c_json json,
  c_jsonb jsonb,
  c_enum mood,
  c_text text,
  c_int4 int4,
  c_numeric numeric,
  c_bool bool
);
CREATE TABLE tags (
  id int4 PRIMARY KEY,
  item_id int4 NOT NULL REFERENCES items (id),
  c_uuid uuid,
  label text
);
