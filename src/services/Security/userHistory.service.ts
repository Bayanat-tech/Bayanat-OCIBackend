import oracledb from 'oracledb';
import { PlatformAdminService as Platform, PlatformError } from './platformAdmin.service';

const options = { outFormat: oracledb.OUT_FORMAT_OBJECT };
const read = async (c: oracledb.Connection, sql: string, b: any = {}, extra: any = {}) =>
  (await c.execute<any>(sql, b, { ...options, ...extra })).rows || [];

export class UserHistoryService {
  static async authorize(actor: string, tenant: string) {
    const access = await Platform.assertTenant(actor, tenant);
    const login = actor.trim().toLowerCase();
    if (
      tenant === 'root' ||
      !((login === 'prodadmin' && access.scope === 'ALL') ||
        (login === 'qaadmin' && access.scope === 'SCOPED' && access.tenants.includes(tenant)))
    ) {
      throw new PlatformError('User history is restricted to PRODADMIN and QAADMIN in their allowed tenants', 403);
    }
    return access;
  }

  static async list(actor: string, tenant: string, input: any = {}) {
    await this.authorize(actor, tenant);
    const page = Math.max(1, Math.min(100000, Number.isFinite(Number(input.page)) ? Math.floor(Number(input.page)) || 1 : 1));
    const search = String(input.search || '').trim().slice(0, 100).toLowerCase();
    const like = search ? `%${search}%` : '';

    return Platform.root(async c => {
      const signupFilter =
        `TENANT_ID=:tenant` +
        (search
          ? ` AND (LOWER(EMAIL) LIKE :like OR LOWER(COMPANY_CODE) LIKE :like OR LOWER(JSON_VALUE(PAYLOAD,'$.loginid' NULL ON ERROR)) LIKE :like OR LOWER(JSON_VALUE(PAYLOAD,'$.name' NULL ON ERROR)) LIKE :like)`
          : '');
      const signupBinds: any = { tenant, ...(search ? { like } : {}) };
      const signupCount = Number(
        (await read(c, `SELECT COUNT(*) CNT FROM CUSTOMERS.SEC_PUBLIC_SIGNUP WHERE ${signupFilter}`, signupBinds))[0]?.CNT || 0,
      );
      const signupRows = await read(
        c,
        `SELECT SIGNUP_ID, EMAIL, TENANT_ID, COMPANY_CODE, STATE, SETUP_STATUS,
                JSON_VALUE(PAYLOAD,'$.publicCompanyCode' NULL ON ERROR) PUBLIC_COMPANY_CODE,
                JSON_VALUE(PAYLOAD,'$.name' NULL ON ERROR) COMPANY_NAME,
                JSON_VALUE(PAYLOAD,'$.loginid' NULL ON ERROR) LOGINID,
                JSON_VALUE(PAYLOAD,'$.username' NULL ON ERROR) USERNAME,
                TO_CHAR(CREATED_AT,'YYYY-MM-DD HH24:MI:SS') CREATED_AT,
                TO_CHAR(EXPIRES_AT,'YYYY-MM-DD HH24:MI:SS') EXPIRES_AT,
                CASE WHEN STATE='PENDING' AND EXPIRES_AT <= CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP) THEN 'Y' ELSE 'N' END IS_EXPIRED
         FROM CUSTOMERS.SEC_PUBLIC_SIGNUP
         WHERE ${signupFilter}
         ORDER BY SIGNUP_ID DESC
         OFFSET :offset ROWS FETCH NEXT 20 ROWS ONLY`,
        { ...signupBinds, offset: (page - 1) * 20 },
      );

      const userFilter =
        `m.TENANT_ID=:tenant` +
        (search
          ? ` AND (LOWER(TRIM(u.LOGINID)) LIKE :like OR LOWER(TRIM(u.EMAIL_ID)) LIKE :like OR LOWER(TRIM(u.USERNAME)) LIKE :like OR LOWER(TRIM(u.COMPANY_CODE)) LIKE :like)`
          : '');
      const userBinds: any = { tenant, ...(search ? { like } : {}) };
      const userCount = Number(
        (await read(
          c,
          `SELECT COUNT(*) CNT FROM CUSTOMERS.SEC_LOGINTEST u JOIN CUSTOMERS.USER_TENANT_MAPPING m ON UPPER(TRIM(m.LOGINID))=UPPER(TRIM(u.LOGINID)) WHERE ${userFilter}`,
          userBinds,
        ))[0]?.CNT || 0,
      );
      const userRows = await read(
        c,
        `SELECT u.ID, TRIM(u.LOGINID) LOGINID, TRIM(u.USERNAME) USERNAME, TRIM(u.EMAIL_ID) EMAIL_ID,
                TRIM(u.COMPANY_CODE) COMPANY_CODE, m.TENANT_ID, u.STATUS, u.ACTIVE_FLAG,
                CASE WHEN EXISTS(SELECT 1 FROM CUSTOMERS.SEC_PLATFORM_ADMIN pa WHERE UPPER(TRIM(pa.LOGINID))=UPPER(TRIM(u.LOGINID))) THEN 'Y' ELSE 'N' END IS_PLATFORM_ADMIN,
                TO_CHAR(u.CREATED_AT,'YYYY-MM-DD HH24:MI:SS') CREATED_AT
         FROM CUSTOMERS.SEC_LOGINTEST u
         JOIN CUSTOMERS.USER_TENANT_MAPPING m ON UPPER(TRIM(m.LOGINID))=UPPER(TRIM(u.LOGINID))
         WHERE ${userFilter}
         ORDER BY u.ID DESC
         OFFSET :offset ROWS FETCH NEXT 20 ROWS ONLY`,
        { ...userBinds, offset: (page - 1) * 20 },
      );

      return {
        page,
        signups: { count: signupCount, rows: signupRows },
        users: { count: userCount, rows: userRows },
      };
    });
  }

  static async clearPending(actor: string, tenant: string) {
    const access = await Platform.getAccess(actor);
    const login = actor.trim().toLowerCase();
    if (!access || !((login === 'prodadmin' && access.scope === 'ALL') || (login === 'qaadmin' && access.scope === 'SCOPED'))) {
      throw new PlatformError('User history is restricted to PRODADMIN and QAADMIN', 403);
    }
    if (tenant !== 'all') await this.authorize(actor, tenant);

    return Platform.root(async c => {
      try {
        const binds: any = {};
        let filter = `STATE='PENDING'`;
        if (tenant !== 'all') {
          filter += ` AND TENANT_ID=:tenant`;
          binds.tenant = tenant;
        } else if (access.scope === 'SCOPED') {
          const allowed = access.tenants.filter(t => t !== 'root');
          if (!allowed.length) return { deleted: 0 };
          filter += ` AND (${allowed.map((t, i) => { binds[`t${i}`] = t; return `TENANT_ID=:t${i}`; }).join(' OR ')})`;
        }
        const countRes = await read(c, `SELECT COUNT(*) CNT FROM CUSTOMERS.SEC_PUBLIC_SIGNUP WHERE ${filter}`, binds);
        const count = Number(countRes[0]?.CNT || 0);
        if (!count) return { deleted: 0 };
        await c.execute(`DELETE FROM CUSTOMERS.SEC_PUBLIC_SIGNUP WHERE ${filter}`, binds);
        await Platform.audit(actor, tenant === 'all' ? 'root' : tenant, '', 'DELETE', 'USER_HISTORY_CLEAR_PENDING', { deleted: count }, c);
        await c.commit();
        return { deleted: count };
      } catch (e) {
        await c.rollback();
        throw e;
      }
    });
  }

  static async removeSignup(actor: string, tenant: string, signupId: number) {
    await this.authorize(actor, tenant);
    if (!Number.isSafeInteger(signupId) || signupId < 1) {
      throw new PlatformError('Choose a valid registration history record');
    }
    return Platform.root(async c => {
      try {
        const [row] = await read(
          c,
          `SELECT SIGNUP_ID, EMAIL, TENANT_ID, COMPANY_CODE, STATE,
                  JSON_VALUE(PAYLOAD,'$.loginid' NULL ON ERROR) LOGINID
           FROM CUSTOMERS.SEC_PUBLIC_SIGNUP WHERE SIGNUP_ID=:signupId AND TENANT_ID=:tenant FOR UPDATE`,
          { signupId, tenant },
        );
        if (!row) throw new PlatformError('Registration record not found in this tenant', 404);
        await c.execute(`DELETE FROM CUSTOMERS.SEC_PUBLIC_SIGNUP WHERE SIGNUP_ID=:signupId AND TENANT_ID=:tenant`, {
          signupId,
          tenant,
        });
        await Platform.audit(
          actor,
          tenant,
          String(row.COMPANY_CODE || ''),
          'DELETE',
          'USER_HISTORY_SIGNUP',
          { signupId, email: row.EMAIL, loginid: row.LOGINID, state: row.STATE },
          c,
        );
        await c.commit();
        return { signupId, email: row.EMAIL, loginid: row.LOGINID, deleted: true };
      } catch (e) {
        await c.rollback();
        throw e;
      }
    });
  }

  static async removeUser(actor: string, tenant: string, input: any = {}) {
    const access = await this.authorize(actor, tenant);
    const loginid = String(input.loginid || '').trim();
    const email = String(input.email || '').trim().toLowerCase();
    const id = input.id !== undefined && input.id !== null && input.id !== '' ? Number(input.id) : undefined;
    if (!loginid && !email && (!id || !Number.isSafeInteger(id))) {
      throw new PlatformError('Provide a user id, login ID, or email to remove');
    }

    return Platform.scope(tenant, async (c, owner) => {
      try {
        const whereParts: string[] = [];
        const binds: any = { tenant };
        if (id && Number.isSafeInteger(id)) {
          whereParts.push('u.ID=:id');
          binds.id = id;
        }
        if (loginid) {
          whereParts.push('UPPER(TRIM(u.LOGINID))=UPPER(:loginid)');
          binds.loginid = loginid;
        }
        if (email) {
          whereParts.push('LOWER(TRIM(u.EMAIL_ID))=:email');
          binds.email = email;
        }

        const matches = await read(
          c,
          `SELECT u.ID, TRIM(u.LOGINID) LOGINID, TRIM(u.EMAIL_ID) EMAIL_ID, TRIM(u.COMPANY_CODE) COMPANY_CODE,
                  CASE WHEN EXISTS(SELECT 1 FROM CUSTOMERS.SEC_PLATFORM_ADMIN pa WHERE UPPER(TRIM(pa.LOGINID))=UPPER(TRIM(u.LOGINID))) THEN 'Y' ELSE 'N' END IS_PLATFORM_ADMIN
           FROM CUSTOMERS.SEC_LOGINTEST u
           WHERE (${whereParts.join(' OR ')})
             AND EXISTS(SELECT 1 FROM CUSTOMERS.USER_TENANT_MAPPING m WHERE UPPER(TRIM(m.LOGINID))=UPPER(TRIM(u.LOGINID)) AND m.TENANT_ID=:tenant)`,
          binds,
        );
        if (!matches.length) throw new PlatformError('User record not found in this tenant', 404);
        if (matches.some(m => m.IS_PLATFORM_ADMIN === 'Y')) {
          throw new PlatformError('Protected platform administrator accounts cannot be deleted', 403);
        }

        const removed: any[] = [];
        for (const user of matches) {
          if (access.scope === 'SCOPED') {
            const otherTenants = await read(
              c,
              `SELECT TENANT_ID FROM CUSTOMERS.USER_TENANT_MAPPING WHERE UPPER(TRIM(LOGINID))=UPPER(:loginid) AND TENANT_ID<>:tenant`,
              { loginid: user.LOGINID, tenant },
            );
            if (otherTenants.some(t => !access.tenants.includes(t.TENANT_ID))) {
              throw new PlatformError(`User ${user.LOGINID} also belongs to another tenant outside your scope`, 403);
            }
          }
          await c.execute(`DELETE FROM ${owner}.SEC_LOGIN WHERE UPPER(TRIM(LOGINID))=UPPER(:loginid)`, {
            loginid: user.LOGINID,
          });
          await c.execute(
            `DELETE FROM CUSTOMERS.USER_TENANT_MAPPING WHERE UPPER(TRIM(LOGINID))=UPPER(:loginid) AND TENANT_ID=:tenant`,
            { loginid: user.LOGINID, tenant },
          );
          const remainingMappings = await read(
            c,
            `SELECT 1 FROM CUSTOMERS.USER_TENANT_MAPPING WHERE UPPER(TRIM(LOGINID))=UPPER(:loginid) FETCH FIRST 1 ROWS ONLY`,
            { loginid: user.LOGINID },
          );
          if (!remainingMappings.length) {
            await c.execute(`DELETE FROM CUSTOMERS.SEC_LOGINTEST WHERE ID=:id`, { id: user.ID });
          }
          if (user.EMAIL_ID) {
            await c.execute(
              `DELETE FROM CUSTOMERS.SEC_PUBLIC_SIGNUP WHERE LOWER(EMAIL)=LOWER(:email) AND TENANT_ID=:tenant`,
              { email: user.EMAIL_ID, tenant },
            );
          }
          await Platform.audit(
            actor,
            tenant,
            String(user.COMPANY_CODE || ''),
            'DELETE',
            'USER_HISTORY_ACCOUNT',
            { id: user.ID, loginid: user.LOGINID, email: user.EMAIL_ID },
            c,
          );
          removed.push({ id: user.ID, loginid: user.LOGINID, email: user.EMAIL_ID });
        }

        await c.commit();
        return { removed };
      } catch (e) {
        await c.rollback();
        throw e;
      }
    });
  }
}
