import { sql } from '@vercel/postgres';

export default async function handler(req, res) {
  try {
    // 1. 公告表 (Announcements)
    await sql`
      CREATE TABLE IF NOT EXISTS Announcements (
        id SERIAL PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        content TEXT,
        tag VARCHAR(50),
        cover_url TEXT,
        tag_color VARCHAR(50),
        show_cover BOOLEAN DEFAULT FALSE,
        slug VARCHAR(255),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `;

    // 2. 下载表 (Downloads) - 存版本号和安装包链接
    await sql`
      CREATE TABLE IF NOT EXISTS Downloads (
        id SERIAL PRIMARY KEY,
        platform VARCHAR(20) NOT NULL, -- 'android' 或 'ios'
        version VARCHAR(20) NOT NULL,  -- 如 '1.0.2'
        url TEXT NOT NULL,             -- APK/IPA 的 Blob 下载链接
        changelog TEXT,                -- 更新日志
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `;

    // 3. 二创角色/故事表 (Creations)
    await sql`
      CREATE TABLE IF NOT EXISTS Creations (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) NOT NULL,    -- 角色名或标题
        description TEXT,              -- 背景故事或介绍
        image_url TEXT,                -- 立绘/插图链接
        type VARCHAR(20) DEFAULT 'illustration', -- 类型: 'illustration'(插画), 'character'(角色), 'script'(剧情), 'other'(其他)
        author VARCHAR(50),            -- 作者
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `;

    // 4. 用户表 (Users)
    await sql`
      CREATE TABLE IF NOT EXISTS Users (
        id SERIAL PRIMARY KEY,
        username VARCHAR(50) UNIQUE NOT NULL,
        email VARCHAR(100) UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        avatar_url TEXT,
        bio TEXT,
        role VARCHAR(20) DEFAULT 'user',
        status VARCHAR(20) DEFAULT 'active',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `;

    // 5. 谱面表 (Charts)
    await sql`
      CREATE TABLE IF NOT EXISTS Charts (
        id SERIAL PRIMARY KEY,
        title VARCHAR(100) NOT NULL,
        artist VARCHAR(100),
        charter VARCHAR(100), -- 谱师
        difficulty VARCHAR(20),
        level VARCHAR(10),
        bpm VARCHAR(50), -- BPM
        offset_val NUMERIC(10, 3), -- Offset (renamed to avoid keyword conflict if any, though OFFSET is a keyword)
        cover_url TEXT,
        chart_url TEXT,
        file_url TEXT, -- no longer NOT NULL: new uploads store the unpacked package instead of the original zip
        audio_url TEXT,
        meta_url TEXT, -- standalone URL of the package's meta.json
        extra_url TEXT, -- standalone URL of the package's extra.json (may be null)
        assets_manifest TEXT, -- JSON string listing every uploaded package asset
        uploader_id INTEGER REFERENCES Users(id),
        description TEXT,
        play_count INTEGER DEFAULT 0,
        like_count INTEGER DEFAULT 0,
        status VARCHAR(20) DEFAULT 'pending',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `;

    // 8. 团队成员表 (TeamMembers)
    await sql`
      CREATE TABLE IF NOT EXISTS TeamMembers (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        role VARCHAR(100) NOT NULL,
        avatar_url TEXT,
        group_name VARCHAR(50) NOT NULL, -- 'Developers', 'Designers', etc.
        social_links TEXT, -- JSON string for social links
        description TEXT, -- 个人描述
        user_id INTEGER REFERENCES Users(id), -- 关联的用户ID
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `;

    // 6. 用户关系表 (UserRelations)
    await sql`
      CREATE TABLE IF NOT EXISTS UserRelations (
        follower_id INTEGER REFERENCES Users(id),
        following_id INTEGER REFERENCES Users(id),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (follower_id, following_id)
      );
    `;

    // 7. 成绩表 (Scores)
    await sql`
      CREATE TABLE IF NOT EXISTS Scores (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES Users(id),
        chart_id INTEGER REFERENCES Charts(id),
        score INTEGER NOT NULL,
        acc NUMERIC(5, 2) NOT NULL, -- Accuracy percentage
        perfect_big INTEGER DEFAULT 0,
        perfect_small INTEGER DEFAULT 0,
        great INTEGER DEFAULT 0,
        good INTEGER DEFAULT 0,
        bad INTEGER DEFAULT 0,
        miss INTEGER DEFAULT 0,
        max_combo INTEGER DEFAULT 0,
        rank VARCHAR(10), -- 'M', 'SS', 'S', 'A', 'B', 'C', 'F'
        reality NUMERIC(5, 2), -- Calculated rating
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `;

    // 9. 验证码表 (VerificationCodes) - for registration/email verification
    await sql`
      CREATE TABLE IF NOT EXISTS VerificationCodes (
        email VARCHAR(255) PRIMARY KEY,
        code VARCHAR(16) NOT NULL,
        expires_at TIMESTAMP NOT NULL
      );
    `;

    // 10. 密码重置表 (PasswordResetCodes)
    await sql`
      CREATE TABLE IF NOT EXISTS PasswordResetCodes (
        email VARCHAR(255) PRIMARY KEY,
        code VARCHAR(16) NOT NULL,
        expires_at TIMESTAMP NOT NULL
      );
    `;

    // 11. 关注关系 (Follows)
    await sql`
      CREATE TABLE IF NOT EXISTS Follows (
        follower_id INTEGER REFERENCES Users(id),
        following_id INTEGER REFERENCES Users(id),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (follower_id, following_id)
      );
    `;

    return res.status(200).json({ message: 'All tables created successfully!' });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
}
