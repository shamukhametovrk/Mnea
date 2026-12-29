-- Физическая модель v1. Создание новой базы, без изменения ранее созданного проекта.
-- На каждом соединении задаются foreign_keys, busy_timeout и synchronous.
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = DELETE;
PRAGMA synchronous = FULL;

BEGIN IMMEDIATE;

CREATE TABLE project (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    project_id TEXT NOT NULL UNIQUE,
    init_state TEXT NOT NULL CHECK (init_state IN ('pending','ready')),
    instructions_hash TEXT NOT NULL,
    init_original TEXT,
    init_expected TEXT,
    CHECK ((init_state='ready' AND init_original IS NULL AND init_expected IS NULL)
        OR (init_state='pending' AND init_original IS NOT NULL AND init_expected IS NOT NULL))
) STRICT;

-- Последняя строка по seq определяет текущую редакцию. plan_id обеспечивает повтор apply.
CREATE TABLE revisions (
    seq INTEGER PRIMARY KEY,
    rev TEXT NOT NULL UNIQUE,
    parent INTEGER UNIQUE REFERENCES revisions(seq),
    plan_id TEXT UNIQUE,
    saved_at TEXT NOT NULL,
    changed_ids TEXT NOT NULL CHECK (json_valid(changed_ids) AND json_type(changed_ids)='array'),
    CHECK ((seq=1 AND parent IS NULL AND plan_id IS NULL) OR
           (seq>1 AND parent IS NOT NULL AND parent=seq-1 AND plan_id IS NOT NULL))
) STRICT;

CREATE TABLE identities (
    id TEXT PRIMARY KEY,
    first_seq INTEGER NOT NULL REFERENCES revisions(seq)
) STRICT;

-- Неизменяемые байты опубликованных документов и вложений.
CREATE TABLE blobs (
    hash TEXT PRIMARY KEY CHECK (length(hash)=64),
    content BLOB NOT NULL
) STRICT;

-- Интервал [since, until). При удалении закрывается последняя версия.
CREATE TABLE versions (
    id TEXT NOT NULL REFERENCES identities(id),
    since INTEGER NOT NULL REFERENCES revisions(seq),
    until INTEGER REFERENCES revisions(seq),
    doc_path TEXT NOT NULL,
    doc_hash TEXT NOT NULL REFERENCES blobs(hash),
    asset_path TEXT,
    asset_hash TEXT REFERENCES blobs(hash),
    PRIMARY KEY (id, since),
    CHECK (until IS NULL OR until > since),
    CHECK ((asset_path IS NULL)=(asset_hash IS NULL))
) STRICT;
CREATE UNIQUE INDEX active_id ON versions(id) WHERE until IS NULL;
CREATE UNIQUE INDEX active_doc ON versions(doc_path) WHERE until IS NULL;
CREATE UNIQUE INDEX active_asset ON versions(asset_path) WHERE until IS NULL;
CREATE INDEX version_end ON versions(until, since);

-- Содержимое плана физически отделено от опубликованных байтов.
CREATE TABLE plans (
    plan_id TEXT PRIMARY KEY,
    base INTEGER NOT NULL REFERENCES revisions(seq),
    expires_at INTEGER NOT NULL,
    format INTEGER NOT NULL,
    preview TEXT NOT NULL CHECK (json_valid(preview))
) STRICT;

CREATE TABLE planned_files (
    plan_id TEXT NOT NULL REFERENCES plans(plan_id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    op TEXT NOT NULL CHECK (op IN ('create','update','restore','delete')),
    doc_path TEXT,
    doc BLOB,
    asset_path TEXT,
    asset BLOB,
    PRIMARY KEY (plan_id, id),
    CHECK ((doc_path IS NULL)=(doc IS NULL)),
    CHECK ((asset_path IS NULL)=(asset IS NULL)),
    CHECK ((op='delete')=(doc IS NULL)),
    CHECK (op<>'delete' OR asset IS NULL)
) STRICT;

-- Производные таблицы доступны только для текущего снимка.
CREATE TABLE index_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton=1),
    seq INTEGER NOT NULL REFERENCES revisions(seq),
    algorithm INTEGER NOT NULL
) STRICT;
-- slot совпадает с rowid в search. Секции BR указывают на документ BRD.
CREATE TABLE indexed_items (
    slot INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    owner TEXT NOT NULL REFERENCES identities(id),
    type TEXT NOT NULL,
    kind TEXT,
    state TEXT CHECK (state IN ('open','resolved','withdrawn'))
) STRICT;
CREATE INDEX by_type ON indexed_items(type,kind,state);
CREATE TABLE edges (
    source TEXT NOT NULL REFERENCES indexed_items(id) DEFERRABLE INITIALLY DEFERRED,
    field TEXT NOT NULL,
    target TEXT NOT NULL REFERENCES indexed_items(id) DEFERRABLE INITIALLY DEFERRED,
    PRIMARY KEY(source,field)
) STRICT;
CREATE INDEX incoming ON edges(target,source);
CREATE TABLE mentions (
    term TEXT NOT NULL REFERENCES indexed_items(id) DEFERRABLE INITIALLY DEFERRED,
    source TEXT NOT NULL REFERENCES indexed_items(id) DEFERRABLE INITIALLY DEFERRED,
    field TEXT NOT NULL,
    start_byte INTEGER NOT NULL,
    end_byte INTEGER NOT NULL,
    PRIMARY KEY(term,source,field,start_byte),
    CHECK (end_byte>start_byte AND start_byte>=0)
) STRICT;
CREATE INDEX mentions_by_source ON mentions(source);
CREATE VIRTUAL TABLE search USING fts5(
    id UNINDEXED, title, body, aliases, attachment,
    tokenize='unicode61'
);

PRAGMA user_version=1;
COMMIT;
