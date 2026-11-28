// Adapter guard: intentionally no HTTP implementation. One in-flight operation per instance.
// Serialized checkpoint retains attempts, budget and halt state; caller must persist before dispatch.
export class EvidenceBudget {
    constructor({ limit = 0, checkpoint = null } = {}) {
        if (!Number.isSafeInteger(limit) || limit < 0)
            throw Error('无效预算');
        this.limit = limit;
        this.used = 0;
        this.halted = false;
        this.active = false;
        this.busy = false;
        this.reason = null;
        this.done = new Set();
        if (checkpoint) {
            if (checkpoint.limit !== limit || !Number.isSafeInteger(checkpoint.used) || checkpoint.used < 0 || checkpoint.used > limit || typeof checkpoint.halted !== 'boolean' || typeof checkpoint.active !== 'boolean' || !Array.isArray(checkpoint.done) || checkpoint.done.some(x => typeof x !== 'string' || !x) || new Set(checkpoint.done).size !== checkpoint.done.length || checkpoint.done.length > checkpoint.used)
                throw Error('无效任务检查点');
            this.used = checkpoint.used;
            this.halted = checkpoint.halted || checkpoint.active;
            this.reason = checkpoint.active ? 'interrupted-inflight' : checkpoint.reason ?? null;
            this.done = new Set(checkpoint.done);
        }
    }
    checkpoint() { return { limit: this.limit, used: this.used, halted: this.halted, active: this.active, reason: this.reason, done: [...this.done] }; }
    // The read callback is not called unless budget is reserved and durable persistence acknowledged.
    async read(key, adapter, { authorized = false, persist, validate } = {}) {
        if (authorized !== true || typeof key !== 'string' || !key || typeof adapter !== 'function' || typeof persist !== 'function' || typeof validate !== 'function')
            throw Error('需要明确授权、验证器及检查点持久化');
        if (this.busy || this.active || this.halted || this.used >= this.limit || this.done.has(key))
            throw Error('任务已停止、预算耗尽、重复或存在在途请求');
        this.busy = true;
        this.active = true;
        this.used++;
        try {
            await persist(this.checkpoint());
            const value = await adapter();
            if (await validate(value) !== true)
                throw Error('无效响应');
            this.done.add(key);
            this.active = false;
            await persist(this.checkpoint(), { key, value });
            return value;
        }
        catch (e) {
            this.active = false;
            this.halted = true;
            this.reason = 'adapter-or-persistence-failure';
            try {
                await persist(this.checkpoint());
            }
            catch { }
            throw e;
        }
        finally {
            this.busy = false;
        }
    }
}
