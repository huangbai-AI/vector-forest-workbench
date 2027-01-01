#import <Cocoa/Cocoa.h>
#import <CommonCrypto/CommonDigest.h>

static NSString *vfSha256Hex(NSData *data) {
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(data.bytes, (CC_LONG)data.length, digest);
    NSMutableString *hex = [NSMutableString stringWithCapacity:CC_SHA256_DIGEST_LENGTH * 2];
    for (int i = 0; i < CC_SHA256_DIGEST_LENGTH; i++) {
        [hex appendFormat:@"%02x", digest[i]];
    }
    return hex;
}

static BOOL vfIsValidSkillSlug(NSString *slug) {
    if (![slug isKindOfClass:NSString.class] || slug.length == 0 || slug.length > 80) return NO;
    if ([slug hasPrefix:@"."] || [slug containsString:@"/"] || [slug containsString:@"\\"] || [slug containsString:@".."]) return NO;
    NSRegularExpression *re = [NSRegularExpression regularExpressionWithPattern:@"^[a-zA-Z0-9._\\u4e00-\\u9fa5-]+$" options:0 error:nil];
    return [re numberOfMatchesInString:slug options:0 range:NSMakeRange(0, slug.length)] == 1;
}

static BOOL vfIsIgnoredOrSensitiveSkillPath(NSString *relPath) {
    if (!relPath.length) return YES;
    NSSet<NSString *> *ignoredSegs = [NSSet setWithArray:@[
        @".git", @"node_modules", @"__pycache__", @".venv", @"venv",
        @".DS_Store", @"__MACOSX", @".pytest_cache", @".mypy_cache",
        @".vf-sync.json", @".idea", @".vscode"
    ]];
    NSArray<NSString *> *parts = [relPath componentsSeparatedByString:@"/"];
    for (NSString *seg in parts) {
        if ([ignoredSegs containsObject:seg]) return YES;
    }
    NSString *base = parts.lastObject.lowercaseString ?: @"";
    if ([base isEqualToString:@".env"]) return YES;
    if ([base hasPrefix:@".env."] &&
        ![base isEqualToString:@".env.example"] &&
        ![base isEqualToString:@".env.sample"] &&
        ![base isEqualToString:@".env.template"] &&
        ![base isEqualToString:@".env.defaults"]) {
        return YES;
    }
    for (NSString *ext in @[@".pem", @".key", @".p12", @".pfx"]) {
        if ([base hasSuffix:ext]) return YES;
    }
    if ([base isEqualToString:@"id_rsa"] || [base hasPrefix:@"id_rsa."] ||
        [base isEqualToString:@"id_ed25519"] || [base hasPrefix:@"id_ed25519."]) {
        return YES;
    }
    if ([base isEqualToString:@".npmrc"] || [base isEqualToString:@".pypirc"] ||
        [base isEqualToString:@"credentials.json"] ||
        ([base hasPrefix:@"client_secret"] && [base hasSuffix:@".json"])) {
        return YES;
    }
    return NO;
}

static void vfCollectSkillFiles(NSString *rootDir, NSString *curDir, NSString *prefix, NSMutableArray<NSDictionary *> *outEntries) {
    NSFileManager *fm = NSFileManager.defaultManager;
    NSArray<NSString *> *names = [fm contentsOfDirectoryAtPath:curDir error:nil];
    if (!names) return;
    for (NSString *name in names) {
        NSString *rel = prefix.length ? [NSString stringWithFormat:@"%@/%@", prefix, name] : name;
        if (vfIsIgnoredOrSensitiveSkillPath(rel)) continue;
        NSString *full = [curDir stringByAppendingPathComponent:name];
        NSDictionary *attrs = [fm attributesOfItemAtPath:full error:nil];
        if (!attrs) continue;
        NSString *fileType = attrs[NSFileType];
        if ([fileType isEqualToString:NSFileTypeSymbolicLink]) continue;
        if ([fileType isEqualToString:NSFileTypeDirectory]) {
            vfCollectSkillFiles(rootDir, full, rel, outEntries);
        } else if ([fileType isEqualToString:NSFileTypeRegular]) {
            unsigned long long fsize = [attrs[NSFileSize] unsignedLongLongValue];
            if (fsize > 80ULL * 1024ULL * 1024ULL) continue;
            NSData *data = [NSData dataWithContentsOfFile:full];
            if (!data) continue;
            NSString *normRel = (!prefix.length && [rel.lowercaseString isEqualToString:@"skill.md"]) ? @"SKILL.md" : rel;
            [outEntries addObject:@{
                @"path": normRel,
                @"fullPath": full,
                @"size": @(data.length),
                @"sha": vfSha256Hex(data),
            }];
        }
    }
}

static NSString *vfComputeEntriesContentHash(NSArray<NSDictionary *> *entries) {
    NSArray<NSDictionary *> *sorted = [entries sortedArrayUsingComparator:^NSComparisonResult(NSDictionary *a, NSDictionary *b) {
        NSData *da = [a[@"path"] dataUsingEncoding:NSUTF8StringEncoding];
        NSData *db = [b[@"path"] dataUsingEncoding:NSUTF8StringEncoding];
        NSUInteger minLen = MIN(da.length, db.length);
        int cmp = minLen > 0 ? memcmp(da.bytes, db.bytes, minLen) : 0;
        if (cmp < 0) return NSOrderedAscending;
        if (cmp > 0) return NSOrderedDescending;
        if (da.length < db.length) return NSOrderedAscending;
        if (da.length > db.length) return NSOrderedDescending;
        return NSOrderedSame;
    }];
    NSMutableString *manifest = [NSMutableString string];
    for (NSDictionary *row in sorted) {
        [manifest appendFormat:@"%@\t%@\t%@\n", row[@"path"], row[@"size"], row[@"sha"]];
    }
    NSString *fullHex = vfSha256Hex([manifest dataUsingEncoding:NSUTF8StringEncoding]);
    return fullHex.length >= 16 ? [fullHex substringToIndex:16] : fullHex;
}

static NSDictionary *vfListLocalSkills(void) {
    NSFileManager *fm = NSFileManager.defaultManager;
    NSString *customRoot = NSProcessInfo.processInfo.environment[@"WORKBENCH_LOCAL_SKILLS_DIR"];
    NSString *codexDir = customRoot.length ? customRoot : [NSHomeDirectory() stringByAppendingPathComponent:@".codex/skills"];
    BOOL isDir = NO;
    if (![fm fileExistsAtPath:codexDir isDirectory:&isDir] || !isDir) {
        return @{ @"ok": @YES, @"baseDir": @"~/.codex/skills", @"skills": @{} };
    }
    NSArray<NSString *> *names = [fm contentsOfDirectoryAtPath:codexDir error:nil] ?: @[];
    NSMutableDictionary *skills = [NSMutableDictionary dictionary];
    for (NSString *name in names) {
        if (!vfIsValidSkillSlug(name)) continue;
        NSString *skillDir = [codexDir stringByAppendingPathComponent:name];
        BOOL subDir = NO;
        if (![fm fileExistsAtPath:skillDir isDirectory:&subDir] || !subDir) continue;
        NSMutableArray<NSDictionary *> *entries = [NSMutableArray array];
        vfCollectSkillFiles(skillDir, skillDir, @"", entries);
        BOOL hasSkillMd = NO;
        for (NSDictionary *e in entries) {
            if ([e[@"path"] isEqualToString:@"SKILL.md"]) { hasSkillMd = YES; break; }
        }
        if (!hasSkillMd) continue;
        NSString *contentHash = vfComputeEntriesContentHash(entries);
        NSString *syncedHash = @"";
        NSString *localHash = @"";
        NSString *syncedAt = @"";
        NSData *metaData = [NSData dataWithContentsOfFile:[skillDir stringByAppendingPathComponent:@".vf-sync.json"]];
        if (metaData) {
            NSDictionary *meta = [NSJSONSerialization JSONObjectWithData:metaData options:0 error:nil];
            if ([meta isKindOfClass:NSDictionary.class]) {
                if ([meta[@"syncedHash"] isKindOfClass:NSString.class]) syncedHash = meta[@"syncedHash"];
                if ([meta[@"localHash"] isKindOfClass:NSString.class]) localHash = meta[@"localHash"];
                if ([meta[@"syncedAt"] isKindOfClass:NSString.class]) syncedAt = meta[@"syncedAt"];
            }
        }
        skills[name] = @{
            @"slug": name,
            @"contentHash": contentHash,
            @"fileCount": @(entries.count),
            @"syncedHash": syncedHash,
            @"localHash": localHash,
            @"syncedAt": syncedAt,
        };
    }
    return @{ @"ok": @YES, @"baseDir": @"~/.codex/skills", @"skills": skills };
}

static void vfSanitizeExtractedTree(NSString *dirPath, NSString *prefix) {
    NSFileManager *fm = NSFileManager.defaultManager;
    NSArray<NSString *> *names = [fm contentsOfDirectoryAtPath:dirPath error:nil] ?: @[];
    for (NSString *name in names) {
        NSString *rel = prefix.length ? [NSString stringWithFormat:@"%@/%@", prefix, name] : name;
        NSString *full = [dirPath stringByAppendingPathComponent:name];
        NSDictionary *attrs = [fm attributesOfItemAtPath:full error:nil];
        if (!attrs) continue;
        if ([attrs[NSFileType] isEqualToString:NSFileTypeSymbolicLink] || vfIsIgnoredOrSensitiveSkillPath(rel)) {
            [fm removeItemAtPath:full error:nil];
            continue;
        }
        if ([attrs[NSFileType] isEqualToString:NSFileTypeDirectory]) {
            vfSanitizeExtractedTree(full, rel);
        }
    }
}

static NSDictionary *vfSyncLocalSkill(NSString *slug, NSString *versionHash, NSString *zipBase64) {
    if (!vfIsValidSkillSlug(slug)) return @{ @"ok": @NO, @"error": @"Skill 本地目录名称无效" };
    NSData *zipData = [[NSData alloc] initWithBase64EncodedString:(zipBase64 ?: @"") options:0];
    if (!zipData.length) return @{ @"ok": @NO, @"error": @"安装包内容为空" };

    NSFileManager *fm = NSFileManager.defaultManager;
    NSString *customRoot = NSProcessInfo.processInfo.environment[@"WORKBENCH_LOCAL_SKILLS_DIR"];
    NSString *codexDir = customRoot.length ? customRoot : [NSHomeDirectory() stringByAppendingPathComponent:@".codex/skills"];
    NSString *geminiDir = customRoot.length
        ? [[codexDir stringByDeletingLastPathComponent] stringByAppendingPathComponent:@"gemini-skills"]
        : [NSHomeDirectory() stringByAppendingPathComponent:@".gemini/skills"];

    [fm createDirectoryAtPath:codexDir withIntermediateDirectories:YES attributes:nil error:nil];
    NSString *uid = [[[NSUUID UUID] UUIDString] substringToIndex:8];
    NSString *workRoot = [NSTemporaryDirectory() stringByAppendingPathComponent:[NSString stringWithFormat:@"vf-skill-sync-%@", uid]];
    NSString *zipFile = [workRoot stringByAppendingPathComponent:@"pkg.zip"];
    NSString *extractDir = [workRoot stringByAppendingPathComponent:@"extracted"];
    [fm createDirectoryAtPath:extractDir withIntermediateDirectories:YES attributes:nil error:nil];

    if (![zipData writeToFile:zipFile atomically:YES]) {
        [fm removeItemAtPath:workRoot error:nil];
        return @{ @"ok": @NO, @"error": @"无法写入临时安装包" };
    }

    NSTask *unzip = [[NSTask alloc] init];
    unzip.executableURL = [NSURL fileURLWithPath:@"/usr/bin/ditto"];
    unzip.arguments = @[@"-x", @"-k", zipFile, extractDir];
    if (![unzip launchAndReturnError:nil]) {
        [fm removeItemAtPath:workRoot error:nil];
        return @{ @"ok": @NO, @"error": @"启动系统解压工具失败" };
    }
    [unzip waitUntilExit];
    if (unzip.terminationStatus != 0) {
        [fm removeItemAtPath:workRoot error:nil];
        return @{ @"ok": @NO, @"error": @"解压 Skill 安装包失败" };
    }

    vfSanitizeExtractedTree(extractDir, @"");

    // Unwrap single top-level wrapper folder if needed
    NSString *contentRoot = extractDir;
    for (int depth = 0; depth < 2; depth++) {
        if ([fm fileExistsAtPath:[contentRoot stringByAppendingPathComponent:@"SKILL.md"]] ||
            [fm fileExistsAtPath:[contentRoot stringByAppendingPathComponent:@"skill.md"]]) {
            break;
        }
        NSArray<NSString *> *topItems = [fm contentsOfDirectoryAtPath:contentRoot error:nil] ?: @[];
        if (topItems.count == 1) {
            NSString *candidate = [contentRoot stringByAppendingPathComponent:topItems.firstObject];
            BOOL isSubDir = NO;
            if ([fm fileExistsAtPath:candidate isDirectory:&isSubDir] && isSubDir) {
                contentRoot = candidate;
                continue;
            }
        }
        break;
    }

    if ([fm fileExistsAtPath:[contentRoot stringByAppendingPathComponent:@"skill.md"]] &&
        ![fm fileExistsAtPath:[contentRoot stringByAppendingPathComponent:@"SKILL.md"]]) {
        [fm moveItemAtPath:[contentRoot stringByAppendingPathComponent:@"skill.md"]
                    toPath:[contentRoot stringByAppendingPathComponent:@"SKILL.md"]
                     error:nil];
    }

    if (![fm fileExistsAtPath:[contentRoot stringByAppendingPathComponent:@"SKILL.md"]]) {
        [fm removeItemAtPath:workRoot error:nil];
        return @{ @"ok": @NO, @"error": @"安装包内未找到 SKILL.md" };
    }

    NSString *stageDir = [codexDir stringByAppendingPathComponent:[NSString stringWithFormat:@".vf-stage-%@-%@", slug, uid]];
    NSString *backupDir = [codexDir stringByAppendingPathComponent:[NSString stringWithFormat:@".vf-backup-%@-%@", slug, uid]];
    NSString *targetDir = [codexDir stringByAppendingPathComponent:slug];

    NSError *moveErr = nil;
    if (![fm moveItemAtPath:contentRoot toPath:stageDir error:&moveErr]) {
        [fm removeItemAtPath:workRoot error:nil];
        return @{ @"ok": @NO, @"error": moveErr.localizedDescription ?: @"准备本地目录失败" };
    }

    NSMutableArray<NSDictionary *> *entries = [NSMutableArray array];
    vfCollectSkillFiles(stageDir, stageDir, @"", entries);
    NSString *actualHash = vfComputeEntriesContentHash(entries);
    NSISO8601DateFormatter *iso = [[NSISO8601DateFormatter alloc] init];
    NSString *nowStr = [iso stringFromDate:[NSDate date]];
    NSString *effectiveSyncedHash = versionHash.length ? versionHash : actualHash;
    NSDictionary *syncMeta = @{
        @"slug": slug,
        @"syncedHash": effectiveSyncedHash,
        @"localHash": actualHash,
        @"syncedAt": nowStr,
    };
    NSData *metaJson = [NSJSONSerialization dataWithJSONObject:syncMeta options:NSJSONWritingPrettyPrinted error:nil];
    [metaJson writeToFile:[stageDir stringByAppendingPathComponent:@".vf-sync.json"] atomically:YES];

    BOOL hadExisting = [fm fileExistsAtPath:targetDir];
    if (hadExisting) {
        [fm moveItemAtPath:targetDir toPath:backupDir error:nil];
        NSString *oldGit = [backupDir stringByAppendingPathComponent:@".git"];
        if ([fm fileExistsAtPath:oldGit]) {
            [fm moveItemAtPath:oldGit toPath:[stageDir stringByAppendingPathComponent:@".git"] error:nil];
        }
    }

    if (![fm moveItemAtPath:stageDir toPath:targetDir error:&moveErr]) {
        if (hadExisting) [fm moveItemAtPath:backupDir toPath:targetDir error:nil];
        [fm removeItemAtPath:stageDir error:nil];
        [fm removeItemAtPath:workRoot error:nil];
        return @{ @"ok": @NO, @"error": moveErr.localizedDescription ?: @"写入本地 Skill 目录失败" };
    }
    if (hadExisting) [fm removeItemAtPath:backupDir error:nil];
    [fm removeItemAtPath:workRoot error:nil];

    // Maintain ~/.gemini/skills/<slug> symlink if ~/.gemini/skills exists
    BOOL geminiExists = NO;
    if ([fm fileExistsAtPath:geminiDir isDirectory:&geminiExists] && geminiExists) {
        NSString *linkPath = [geminiDir stringByAppendingPathComponent:slug];
        NSDictionary *linkAttrs = [fm attributesOfItemAtPath:linkPath error:nil];
        NSString *relTarget = customRoot.length ? targetDir : [NSString stringWithFormat:@"../../.codex/skills/%@", slug];
        if (!linkAttrs) {
            [fm createSymbolicLinkAtPath:linkPath withDestinationPath:relTarget error:nil];
        } else if ([linkAttrs[NSFileType] isEqualToString:NSFileTypeSymbolicLink]) {
            [fm removeItemAtPath:linkPath error:nil];
            [fm createSymbolicLinkAtPath:linkPath withDestinationPath:relTarget error:nil];
        }
    }

    return @{
        @"ok": @YES,
        @"slug": slug,
        @"contentHash": actualHash,
        @"syncedHash": effectiveSyncedHash,
        @"localHash": actualHash,
        @"syncedAt": nowStr,
        @"fileCount": @(entries.count),
    };
}

static NSDictionary *vfPackLocalSkill(NSString *slug) {
    if (!vfIsValidSkillSlug(slug)) return @{ @"ok": @NO, @"error": @"Skill 本地目录名称无效" };
    NSFileManager *fm = NSFileManager.defaultManager;
    NSString *customRoot = NSProcessInfo.processInfo.environment[@"WORKBENCH_LOCAL_SKILLS_DIR"];
    NSString *codexDir = customRoot.length ? customRoot : [NSHomeDirectory() stringByAppendingPathComponent:@".codex/skills"];
    NSString *sourceDir = [codexDir stringByAppendingPathComponent:slug];
    BOOL isDir = NO;
    if (![fm fileExistsAtPath:sourceDir isDirectory:&isDir] || !isDir) {
        return @{ @"ok": @NO, @"error": @"本机未找到该 Skill 目录" };
    }
    NSMutableArray<NSDictionary *> *entries = [NSMutableArray array];
    vfCollectSkillFiles(sourceDir, sourceDir, @"", entries);
    BOOL hasSkillMd = NO;
    for (NSDictionary *e in entries) {
        if ([e[@"path"] isEqualToString:@"SKILL.md"]) { hasSkillMd = YES; break; }
    }
    if (!hasSkillMd) return @{ @"ok": @NO, @"error": @"本机该目录中未找到 SKILL.md" };

    NSString *uid = [[[NSUUID UUID] UUIDString] substringToIndex:8];
    NSString *workRoot = [NSTemporaryDirectory() stringByAppendingPathComponent:[NSString stringWithFormat:@"vf-skill-pack-%@", uid]];
    NSString *packFolder = [workRoot stringByAppendingPathComponent:slug];
    NSString *zipFile = [workRoot stringByAppendingPathComponent:@"out.zip"];
    [fm createDirectoryAtPath:packFolder withIntermediateDirectories:YES attributes:nil error:nil];

    for (NSDictionary *e in entries) {
        NSString *dest = [packFolder stringByAppendingPathComponent:e[@"path"]];
        [fm createDirectoryAtPath:[dest stringByDeletingLastPathComponent] withIntermediateDirectories:YES attributes:nil error:nil];
        [fm copyItemAtPath:e[@"fullPath"] toPath:dest error:nil];
    }

    NSTask *zipTask = [[NSTask alloc] init];
    zipTask.executableURL = [NSURL fileURLWithPath:@"/usr/bin/ditto"];
    zipTask.arguments = @[@"-c", @"-k", @"--keepParent", @"--norsrc", packFolder, zipFile];
    if (![zipTask launchAndReturnError:nil]) {
        [fm removeItemAtPath:workRoot error:nil];
        return @{ @"ok": @NO, @"error": @"启动系统打包工具失败" };
    }
    [zipTask waitUntilExit];
    NSData *zipData = [NSData dataWithContentsOfFile:zipFile];
    [fm removeItemAtPath:workRoot error:nil];
    if (zipTask.terminationStatus != 0 || !zipData.length) {
        return @{ @"ok": @NO, @"error": @"打包本机 Skill 目录失败" };
    }

    return @{
        @"ok": @YES,
        @"slug": slug,
        @"fileCount": @(entries.count),
        @"contentHash": vfComputeEntriesContentHash(entries),
        @"zipBase64": [zipData base64EncodedStringWithOptions:0] ?: @"",
    };
}
