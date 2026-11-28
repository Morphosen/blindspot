import { mergeCountEvidence } from './evidence-union.js';
import { refinementPlan, chooseEvidenceRoute } from './refinement.js';
import { reconcileManifests } from './reconcile.js';
import { boundariesFromFile, ratingLayerPlan } from './boundaries.js';
import { qualityFrontier } from './quality.js';
import { classicalCoverage } from './classical.js';
import { posteriorTopK } from './ratings.js';
import { labels } from './scopes.js';
import { prefixRank, acquisitionPlan, verifyPrefixCertificate } from './acquisition.js';
import { comparePeriods } from './compare.js';
import { importData, load, restoreArchive, albumListeners, patchAlbumDetails, assertWorkspaceVersion, workspaceID } from './db.js';
import { analyze } from './core.js';
import { synthetic } from './synthetic.js';
import { fromCSV } from './schema.js';
import { legacyDoubanCircle } from './douban-state.js';
self.onmessage = async ({ data: { id, op, args } }) => {
    try {
        let result;
        if (op === 'import') {
            if (typeof args.text !== 'string' || args.text.length > 128 * 1024 * 1024)
                throw Error('导入文件超过本地解析上限');
            let raw = args.format === 'csv' ? fromCSV(args.text, args.options) : JSON.parse(args.text);
            const expectedWorkspace = Array.isArray(args.expectedWorkspaces) ? args.expectedWorkspaces.find(w => w.id === workspaceID(raw.kind, typeof raw.account === 'string' ? raw.account.trim() : raw.account)) ?? null : undefined;
            result = raw.format === 'blindspot-archive-v1' ? await restoreArchive(raw) : await importData(raw, { expectedWorkspace, sourceText: args.format === 'csv' ? JSON.stringify(raw) : args.text });
        }
        else if (op === 'demo') {
            result = await importData(synthetic(args));
        }
        else if (op === 'douban-circle') {
            result = legacyDoubanCircle(await load(args.w));
        }
        else if (op === 'analyze') {
            args.options ??= {};
            let d = await load(args.w, { includeInactive: true });
            if (!d.workspace)
                throw Error('工作区不存在');
            result = analyze(d, { ...args.options, includeListeners: false });
            for (const row of result.rows)
                delete row.listeners;
            result.workspace = d.workspace;
            let selected = args.options.rosterAt ? new Set(d.workspace.rosterHistory?.find(s => s.at === args.options.rosterAt)?.ids) : null;
            let active = d.users.filter(u => selected ? selected.has(u.id) || u.id === d.workspace.self : (u.active !== false || (args.options.userIds?.length && args.options.userIds.includes(u.id))));
            result.groups = [...new Set(active.filter(u => u.id !== d.workspace.self).flatMap(labels))].sort();
            result.users = active;
            result.batches = d.batches;
            result.tasks = d.tasks;
            result.prefs = d.prefs;
            result.albumOptions = d.albums.map(a => ({ id: a.id, title: a.title }));
        }
        else if (op === 'classical-coverage') {
            result = classicalCoverage(await load(args.w, { includeInactive: true }), args.mapping, args.options || {});
        }
        else if (op === 'posterior-top-k') {
            result = posteriorTopK(args.rows, args.prior, args.options || {});
        }
        else if (op === 'rating-layer-plan') {
            result = ratingLayerPlan(args.profile, args.options || {});
        }
        else if (op === 'rating-boundaries') {
            result = await boundariesFromFile(args.raw, args.options || {});
        }
        else if (op === 'quality-frontier') {
            result = qualityFrontier(args.rows, args.options || {});
        }
        else if (op === 'merge-count-evidence') {
            result = mergeCountEvidence(args.parts, args.options || {});
        }
        else if (op === 'refinement-plan') {
            result = refinementPlan(args.raw, args.checks || [], args.options || {});
        }
        else if (op === 'evidence-route') {
            result = chooseEvidenceRoute(args.plan, args.options || {});
        }
        else if (op === 'reconcile-manifests') {
            result = await reconcileManifests(args.left, args.right, args.options || {});
        }
        else if (op === 'prefix-rank') {
            result = prefixRank(args.raw, args.options || {});
        }
        else if (op === 'verify-prefix-certificate') {
            result = verifyPrefixCertificate(args.raw, args.claimed);
        }
        else if (op === 'acquisition-plan') {
            result = acquisitionPlan(args.users, args.options || {});
        }
        else if (op === 'compare-periods') {
            let d = await load(args.w, { includeInactive: true });
            result = comparePeriods(d, args.first, args.second, args.options || {});
        }
        else if (op === 'album-listeners') {
            result = await albumListeners(args.w, args);
        }
        else if (op === 'patch-albums') {
            result = await patchAlbumDetails(args.w, args.updates);
        }
        else if (op === 'export') {
            let d = await load(args.w, { includeInactive: true });
            assertWorkspaceVersion(d.workspace, args.revision, args.generation);
            result = { format: 'blindspot-archive-v1', exportedAt: new Date().toISOString(), ...d };
        }
        else
            throw Error('unknown op');
        self.postMessage({ id, result });
    }
    catch (e) {
        self.postMessage({ id, error: e.message || String(e) });
    }
};
