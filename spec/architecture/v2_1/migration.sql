-- v1 -> v2, under the caller's existing BEGIN IMMEDIATE. See STORAGE.md.
-- mnea_sha256(blob) returns lowercase hex, using the same digest as init.go.
-- Execute statement by statement. The caller validates, then commits or rolls back.
CREATE TABLE plan_files_v2 (
    plan_id TEXT NOT NULL REFERENCES plans(plan_id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    op TEXT NOT NULL CHECK (op IN ('create','update','restore','delete')),
    doc_path TEXT,
    doc_hash TEXT REFERENCES blobs(hash),
    asset_path TEXT,
    asset_hash TEXT REFERENCES blobs(hash),
    PRIMARY KEY(plan_id,id),
    CHECK ((doc_path IS NULL)=(doc_hash IS NULL)),
    CHECK ((asset_path IS NULL)=(asset_hash IS NULL)),
    CHECK ((op='delete')=(doc_hash IS NULL)),
    CHECK (op<>'delete' OR asset_hash IS NULL)
) STRICT;

INSERT INTO blobs(hash,content)
    SELECT mnea_sha256(doc),doc FROM planned_files WHERE doc IS NOT NULL
    ON CONFLICT(hash) DO NOTHING;
INSERT INTO blobs(hash,content)
    SELECT mnea_sha256(asset),asset FROM planned_files WHERE asset IS NOT NULL
    ON CONFLICT(hash) DO NOTHING;

INSERT INTO plan_files_v2
    SELECT plan_id,id,op,doc_path,
           CASE WHEN doc IS NOT NULL THEN mnea_sha256(doc) END,
           asset_path,CASE WHEN asset IS NOT NULL THEN mnea_sha256(asset) END
    FROM planned_files;

-- Fail before discarding inline bytes if a digest refers to different content.
CREATE TEMP TABLE byte_check (ok INTEGER NOT NULL CHECK(ok=1));
INSERT INTO byte_check
    SELECT a.doc IS d.content AND a.asset IS b.content
    FROM planned_files a JOIN plan_files_v2 z USING(plan_id,id)
    LEFT JOIN blobs d ON d.hash=z.doc_hash
    LEFT JOIN blobs b ON b.hash=z.asset_hash;
DROP TABLE byte_check;
DROP TABLE planned_files;
ALTER TABLE plan_files_v2 RENAME TO planned_files;

CREATE TABLE activity (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    tick INTEGER NOT NULL CHECK(tick>=0)
) STRICT;
INSERT INTO activity VALUES(1,0);

CREATE TABLE proposals (
    proposal TEXT PRIMARY KEY,
    title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 160)
) STRICT;

CREATE TABLE reviews (
    version TEXT PRIMARY KEY REFERENCES plans(plan_id) ON DELETE RESTRICT,
    proposal TEXT NOT NULL REFERENCES proposals(proposal),
    number INTEGER NOT NULL CHECK(number>0),
    previous TEXT UNIQUE,
    state TEXT NOT NULL CHECK(state IN ('open','returned','published','rejected','superseded')),
    generation INTEGER NOT NULL DEFAULT 1 CHECK(generation>0),
    published_seq INTEGER UNIQUE REFERENCES revisions(seq),
    UNIQUE(proposal,number),
    UNIQUE(proposal,version),
    FOREIGN KEY(proposal,previous) REFERENCES reviews(proposal,version),
    CHECK((number=1)=(previous IS NULL)),
    CHECK((state='published')=(published_seq IS NOT NULL)),
    CHECK(previous IS NULL OR previous<>version)
) STRICT;
CREATE UNIQUE INDEX one_tip ON reviews(proposal) WHERE state<>'superseded';

CREATE TABLE drafts (
    draft TEXT PRIMARY KEY,
    base INTEGER NOT NULL REFERENCES revisions(seq),
    save INTEGER NOT NULL CHECK(save>0),
    source_version TEXT REFERENCES reviews(version),
    source_stamp TEXT,
    body TEXT NOT NULL CHECK(json_valid(body) AND json_type(body)='array'),
    reason TEXT,
    CHECK((source_version IS NULL)=(source_stamp IS NULL))
) STRICT;

CREATE TABLE draft_files (
    upload TEXT PRIMARY KEY,
    draft TEXT NOT NULL REFERENCES drafts(draft) ON DELETE CASCADE,
    hash TEXT NOT NULL REFERENCES blobs(hash)
) STRICT;

-- draft_id remains an immutable historical identifier after a draft is consumed.
CREATE TABLE plan_meta (
    plan_id TEXT PRIMARY KEY REFERENCES plans(plan_id) ON DELETE CASCADE,
    origin TEXT NOT NULL CHECK(origin IN ('legacy','direct','draft','revision','correction')),
    draft_id TEXT,
    draft_save INTEGER,
    source_version TEXT REFERENCES reviews(version),
    source_stamp TEXT,
    operations TEXT CHECK(json_valid(operations) AND json_type(operations)='array'),
    item_keys TEXT CHECK(json_valid(item_keys) AND json_type(item_keys)='object'),
    reason TEXT,
    CHECK((draft_id IS NULL)=(draft_save IS NULL)),
    CHECK(draft_save IS NULL OR draft_save>0),
    CHECK((source_version IS NULL)=(source_stamp IS NULL)),
    CHECK((origin IN ('draft','correction'))=(draft_id IS NOT NULL)),
    CHECK((origin IN ('revision','correction'))=(source_version IS NOT NULL)),
    CHECK((origin='legacy')=(operations IS NULL)),
    CHECK((origin='legacy')=(item_keys IS NULL))
) STRICT;
INSERT INTO plan_meta(plan_id,origin) SELECT plan_id,'legacy' FROM plans;

CREATE TABLE comments (
    comment TEXT PRIMARY KEY,
    version TEXT REFERENCES reviews(version),
    seq INTEGER REFERENCES revisions(seq),
    target TEXT,
    reply_to TEXT REFERENCES comments(comment),
    body TEXT NOT NULL CHECK(length(trim(body)) BETWEEN 1 AND 4000),
    channel TEXT NOT NULL CHECK(channel IN ('web','cli')),
    created_at TEXT NOT NULL,
    resolved INTEGER NOT NULL DEFAULT 0 CHECK(resolved IN (0,1)),
    CHECK((version IS NULL)<>(seq IS NULL))
) STRICT;
CREATE INDEX comments_version ON comments(version);
CREATE INDEX comments_revision ON comments(seq);

CREATE TABLE receipts (
    request_key TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64),
    action TEXT NOT NULL,
    scope TEXT NOT NULL,
    result TEXT NOT NULL CHECK(json_valid(result)),
    created_at TEXT NOT NULL
) STRICT;

CREATE TABLE events (
    event INTEGER PRIMARY KEY,
    request_key TEXT UNIQUE REFERENCES receipts(request_key),
    version TEXT REFERENCES reviews(version),
    seq INTEGER REFERENCES revisions(seq),
    action TEXT NOT NULL,
    channel TEXT NOT NULL CHECK(channel IN ('web','cli')),
    details TEXT NOT NULL CHECK(json_valid(details)),
    created_at TEXT NOT NULL,
    CHECK(version IS NOT NULL OR seq IS NOT NULL)
) STRICT;
CREATE INDEX events_version ON events(version,event);
CREATE INDEX events_revision ON events(seq,event);

CREATE VIEW temporary_plans AS
    SELECT p.plan_id,p.expires_at FROM plans p
    WHERE NOT EXISTS (SELECT 1 FROM reviews r WHERE r.version=p.plan_id);

PRAGMA user_version=2;
