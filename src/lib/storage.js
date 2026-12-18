import { supabase } from "./supabaseClient";

const DB_NAME = "tinsky-offline";
const DB_VERSION = 1;
const STORE_NAME = "items";
const OFFLINE_USER_KEY = "tinsky-offline-user";
const hasSupabase = !!supabase;
let activeUserId = null;
let syncStatus = { state: "synced", message: "" };
const listeners = new Set();

function publish(state, message = "", key = null) {
  syncStatus = { state, message, key };
  listeners.forEach((listener) => listener(syncStatus));
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    if (!("indexedDB" in window)) {
      reject(new Error("Este navegador no permite guardar datos sin conexión."));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("No se pudo abrir el almacenamiento local."));
  });
}

async function withStore(mode, operation) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, mode);
    const store = transaction.objectStore(STORE_NAME);
    let request;
    try {
      request = operation(store);
    } catch (error) {
      db.close();
      reject(error);
      return;
    }
    transaction.oncomplete = () => {
      db.close();
      resolve(request?.result);
    };
    transaction.onerror = () => {
      db.close();
      reject(transaction.error || new Error("No se pudo guardar en este dispositivo."));
    };
    transaction.onabort = () => {
      db.close();
      reject(transaction.error || new Error("No se pudo guardar en este dispositivo."));
    };
  });
}

async function valueHash(value) {
  if (value == null) return null;
  const bytes = new TextEncoder().encode(String(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}


const APP_DATA_KEY = "tinsky-app-data";

function sameJson(left, right) {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  try { return JSON.stringify(left) === JSON.stringify(right); } catch { return false; }
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function entityKey(value) {
  if (!isObject(value)) return null;
  if (value.id != null) return "id:" + value.id;
  if (value.cantidad != null) return "cantidad:" + value.cantidad;
  return null;
}

function mergeEntityArrays(base = [], local = [], cloud = [], preferLocal = true) {
  const mapByKey = (items) => new Map((items || []).map((item) => [entityKey(item), item]).filter(([key]) => key != null));
  const baseMap = mapByKey(base);
  const localMap = mapByKey(local);
  const cloudMap = mapByKey(cloud);
  const keys = new Set([...cloudMap.keys(), ...localMap.keys()]);
  const merged = [];
  for (const key of keys) {
    const before = baseMap.get(key);
    const left = localMap.get(key);
    const right = cloudMap.get(key);
    if (left === undefined) {
      if (before === undefined || !sameJson(right, before)) merged.push(right);
      continue;
    }
    if (right === undefined) {
      if (before === undefined || !sameJson(left, before)) merged.push(left);
      continue;
    }
    merged.push(mergeJson(before, left, right, preferLocal));
  }
  return merged;
}

function mergeJson(base, local, cloud, preferLocal = true) {
  if (sameJson(local, cloud)) return local;
  if (base !== undefined) {
    if (sameJson(local, base)) return cloud;
    if (sameJson(cloud, base)) return local;
  }
  if (isObject(local) && isObject(cloud)) {
    const output = {};
    const keys = new Set([
      ...Object.keys(base || {}),
      ...Object.keys(local),
      ...Object.keys(cloud),
    ]);
    for (const key of keys) {
      const value = mergeJson(base?.[key], local[key], cloud[key], preferLocal);
      if (value !== undefined) output[key] = value;
    }
    return output;
  }
  if (Array.isArray(local) && Array.isArray(cloud)) {
    const allItems = [...(base || []), ...local, ...cloud];
    const keyed = allItems.length > 0 && allItems.every((item) => entityKey(item) != null);
    if (keyed) return mergeEntityArrays(base, local, cloud, preferLocal);
    if (allItems.every((item) => !isObject(item))) {
      return [...new Set([...cloud, ...local])];
    }
    return preferLocal ? local : cloud;
  }
  return preferLocal ? (local === undefined ? cloud : local) : (cloud === undefined ? local : cloud);
}

function mergeWorkshopData(baseRaw, localRaw, cloudRaw, preferLocal = true) {
  let base;
  let local;
  let cloud;
  try {
    base = typeof baseRaw === "string" ? JSON.parse(baseRaw) : baseRaw;
    local = typeof localRaw === "string" ? JSON.parse(localRaw) : localRaw;
    cloud = typeof cloudRaw === "string" ? JSON.parse(cloudRaw) : cloudRaw;
  } catch {
    return null;
  }
  if (!isObject(local) || !isObject(cloud)) return null;
  const merged = mergeJson(base, local, cloud, preferLocal);
  if (!isObject(merged)) return null;

  const activeCloudIds = new Set((cloud.products || []).map((product) => product.id).filter(Boolean));
  const deletedProductIds = new Set([
    ...(Array.isArray(local.deletedProductIds) ? local.deletedProductIds : []),
    ...(Array.isArray(cloud.deletedProductIds) ? cloud.deletedProductIds : []),
  ]);
  // Legacy sales keep their original references after a product leaves the catalog.
  // Treat those orphan references as deletions so a stale browser copy cannot restore old cards.
  (cloud.ventas || []).forEach((sale) => {
    if (sale.tipo === "producto" && sale.refId && !activeCloudIds.has(sale.refId)) {
      deletedProductIds.add(sale.refId);
    }
  });
  merged.deletedProductIds = [...deletedProductIds];
  merged.products = (merged.products || []).filter((product) => !deletedProductIds.has(product.id));
  return merged;
}

function itemId(userId, key) {
  return `${userId}::${key}`;
}

async function getRecord(userId, key) {
  return withStore("readonly", (store) => store.get(itemId(userId, key)));
}

async function putRecord(record) {
  return withStore("readwrite", (store) => store.put(record));
}

async function listRecords(userId) {
  const all = await withStore("readonly", (store) => store.getAll());
  return (all || []).filter((record) => record.userId === userId);
}

function offlineUserId() {
  try {
    return localStorage.getItem(OFFLINE_USER_KEY);
  } catch {
    return null;
  }
}

async function getIdentity() {
  if (!hasSupabase) throw new Error("La conexión segura con Supabase no está configurada.");
  const { data, error } = await supabase.auth.getSession();
  const session = data?.session || null;
  if (session?.user?.id) {
    activeUserId = session.user.id;
    try { localStorage.setItem(OFFLINE_USER_KEY, activeUserId); } catch {}
    return { userId: activeUserId, session };
  }
  const cachedUserId = !navigator.onLine ? offlineUserId() : null;
  if (cachedUserId) {
    activeUserId = cachedUserId;
    return { userId: cachedUserId, session: null };
  }
  if (error) throw new Error("No se pudo validar la sesión. Conectate a internet e iniciá sesión.");
  throw new Error("Iniciá sesión para acceder a los datos del taller.");
}

async function fetchCloud(key, userId) {
  const { data, error } = await supabase
    .from("kv_store")
    .select("value, updated_at")
    .eq("key", key)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(error.message || error.code || "No se pudo consultar la copia en la nube.");
  return data || null;
}

async function uploadRecord(record, session, cloudRecord, allowAutoMerge = true) {
  if (!session) {
    publish("offline", "Los cambios están guardados en este dispositivo.");
    return false;
  }
  const cloudVersion = cloudRecord?.updated_at || null;
  const cloudHash = await valueHash(cloudRecord?.value ?? null);
  const versionChanged =
    record.baseCloudAt !== cloudVersion ||
    (record.baseCloudHash !== undefined && record.baseCloudHash !== cloudHash);
  if (record.conflict || versionChanged) {
    if (allowAutoMerge && record.key === APP_DATA_KEY && cloudRecord?.value != null) {
      const localTime = Date.parse(record.localUpdatedAt || 0) || 0;
      const cloudTime = Date.parse(cloudVersion || 0) || 0;
      const mergedValue = mergeWorkshopData(
        record.baseValue,
        record.value,
        cloudRecord.value,
        localTime >= cloudTime
      );
      if (mergedValue) {
        const mergedRecord = {
          ...record,
          value: JSON.stringify(mergedValue),
          dirty: true,
          conflict: false,
          baseCloudAt: cloudVersion,
          baseCloudHash: cloudHash,
          baseValue: cloudRecord.value,
          localUpdatedAt: new Date().toISOString(),
        };
        await putRecord(mergedRecord);
        publish("syncing", "Combinando los cambios del dispositivo y la nube…");
        return uploadRecord(mergedRecord, session, cloudRecord, false);
      }
    }
    record.conflict = true;
    await putRecord(record);
    publish("conflict", "Hay cambios que no se pudieron combinar. Elegí qué copia conservar.", record.key);
    return false;
  }
  const updatedAt = new Date().toISOString();
  const { data, error } = await supabase
    .from("kv_store")
    .upsert(
      { key: record.key, value: record.value, user_id: record.userId, updated_at: updatedAt },
      { onConflict: "key" }
    )
    .select("updated_at")
    .single();
  if (error) throw new Error(error.message || error.code || "No se pudo sincronizar con Supabase.");
  const saved = {
    ...record,
    dirty: false,
    conflict: false,
    baseCloudAt: data?.updated_at || updatedAt,
    baseCloudHash: await valueHash(record.value),
    baseValue: record.value,
  };
  await putRecord(saved);
  return true;
}

export const storage = {
  async getItem(key) {
    const { userId, session } = await getIdentity();
    let local = await getRecord(userId, key);

    if (!navigator.onLine || !session) {
      if (local) {
        publish(local.dirty ? "pending" : "offline", local.dirty ? "Hay cambios pendientes de sincronizar." : "Usando los datos guardados en este dispositivo.");
        return local.value;
      }
      throw new Error("Todavía no hay una copia guardada en este dispositivo. Conectate a internet para cargar tus datos.");
    }

    try {
      const cloud = await fetchCloud(key, userId);
      if (local?.dirty) {
        await uploadRecord(local, session, cloud);
        local = await getRecord(userId, key);
        if (local?.conflict) {
          publish("conflict", "Hay cambios que no se pudieron combinar. Elegí qué copia conservar.", key);
        } else {
          publish("synced", "Todos los cambios están sincronizados.");
        }
        return local?.value ?? null;
      }

      local = {
        id: itemId(userId, key),
        userId,
        key,
        value: cloud?.value ?? null,
        dirty: false,
        conflict: false,
        baseCloudAt: cloud?.updated_at || null,
        baseCloudHash: await valueHash(cloud?.value ?? null),
        baseValue: cloud?.value ?? null,
      };
      await putRecord(local);
      publish("synced", "Todos los cambios están sincronizados.");
      return local.value;
    } catch (error) {
      if (local) {
        publish(local.dirty ? "pending" : "offline", "No hay conexión con la nube; se usan los datos guardados en este dispositivo.");
        return local.value;
      }
      throw new Error(`No se pudo cargar "${key}" y todavía no hay una copia local. ${error.message}`);
    }
  },

  async setItem(key, value) {
    const { userId, session } = await getIdentity();
    let local = await getRecord(userId, key);
    if (!local && session && navigator.onLine) {
      try {
        const cloud = await fetchCloud(key, userId);
        local = {
          id: itemId(userId, key), userId, key, value: cloud?.value ?? null,
          dirty: false, conflict: false, baseCloudAt: cloud?.updated_at || null,
          baseCloudHash: await valueHash(cloud?.value ?? null),
          baseValue: cloud?.value ?? null,
        };
      } catch {
        local = { id: itemId(userId, key), userId, key, value: null, dirty: false, conflict: false, baseCloudAt: null };
      }
    }
    let nextValue = value;
    if (key === APP_DATA_KEY && local?.dirty && local.value != null) {
      const incoming = mergeWorkshopData(local.baseValue, value, local.value, true);
      if (incoming) nextValue = JSON.stringify(incoming);
    }
    const record = {
      ...(local || { id: itemId(userId, key), userId, key, baseCloudAt: null }),
      value: nextValue,
      dirty: true,
      conflict: Boolean(local?.conflict),
      localUpdatedAt: new Date().toISOString(),
    };
    await putRecord(record);
    if (!navigator.onLine || !session) {
      publish("pending", "Los cambios están guardados en este dispositivo y se sincronizarán al reconectarte.");
      return true;
    }
    try {
      const cloud = await fetchCloud(key, userId);
      await uploadRecord(record, session, cloud);
      const latest = await getRecord(userId, key);
      if (latest?.conflict) {
        publish("conflict", "Hay cambios que no se pudieron combinar. Elegí qué copia conservar.", key);
      } else if (latest?.dirty) {
        publish("pending", "Los cambios siguen guardados en este dispositivo; se reintentará la sincronización.");
      } else {
        publish("synced", "Todos los cambios están sincronizados.");
      }
    } catch (error) {
      publish("pending", "Los cambios están guardados en este dispositivo y esperan conexión para sincronizarse.");
      console.warn("No se pudo sincronizar ahora; el cambio quedó guardado localmente.", error);
    }
    return true;
  },

  async syncPending() {
    if (!navigator.onLine || !hasSupabase) return;
    let identity;
    try {
      identity = await getIdentity();
    } catch {
      return;
    }
    if (!identity.session) return;
    const records = await listRecords(identity.userId);
    const pending = records.filter((record) => record.dirty);
    if (!pending.length) {
      publish("synced", "Todos los cambios están sincronizados.");
      return;
    }
    publish("syncing", "Sincronizando cambios guardados en este dispositivo…");
    for (const record of pending) {
      try {
        const cloud = await fetchCloud(record.key, identity.userId);
        await uploadRecord(record, identity.session, cloud);
        const latest = await getRecord(identity.userId, record.key);
        if (latest?.conflict) return;
      } catch (error) {
        publish("pending", "Los cambios siguen guardados en este dispositivo; se reintentará la sincronización.");
        console.warn("La sincronización sigue pendiente.", error);
        return;
      }
    }
    publish("synced", "Todos los cambios están sincronizados.");
  },

  async resolveConflict(key, choice) {
    const { userId, session } = await getIdentity();
    if (!session || !navigator.onLine) throw new Error("Conectate a internet para resolver la sincronización.");
    const local = await getRecord(userId, key);
    if (!local?.conflict) return;
    const cloud = await fetchCloud(key, userId);
    if ((choice === "merge" || choice === "cloud") && key === APP_DATA_KEY) {
      const preferLocal = (Date.parse(local.localUpdatedAt || 0) || 0) >= (Date.parse(cloud?.updated_at || 0) || 0);
      const merged = mergeWorkshopData(local.baseValue, local.value, cloud?.value ?? null, preferLocal);
      if (!merged) throw new Error("No pude combinar las dos copias de datos.");
      local.value = JSON.stringify(merged);
      local.baseValue = cloud?.value ?? null;
      local.baseCloudAt = cloud?.updated_at || null;
      local.baseCloudHash = await valueHash(cloud?.value ?? null);
      local.conflict = false;
      local.dirty = true;
      local.localUpdatedAt = new Date().toISOString();
      await putRecord(local);
      await uploadRecord(local, session, cloud);
      return;
    }
    if (choice === "cloud") {
      await putRecord({
        ...local,
        value: cloud?.value ?? null,
        dirty: false,
        conflict: false,
        baseCloudAt: cloud?.updated_at || null,
        baseCloudHash: await valueHash(cloud?.value ?? null),
        baseValue: cloud?.value ?? null,
      });
      publish("synced", "Se conservaron los datos de la nube.");
      return;
    }
    local.baseCloudAt = cloud?.updated_at || null;
    local.baseCloudHash = await valueHash(cloud?.value ?? null);
    local.baseValue = cloud?.value ?? null;
    local.conflict = false;
    local.dirty = true;
    await putRecord(local);
    await uploadRecord(local, session, cloud);
    publish("synced", "Se conservaron los cambios de este dispositivo.");
  },

  rememberOfflineUser(userId) {
    activeUserId = userId || null;
    try {
      if (userId) localStorage.setItem(OFFLINE_USER_KEY, userId);
      else localStorage.removeItem(OFFLINE_USER_KEY);
    } catch {}
  },

  getOfflineUserId: offlineUserId,

  clearOfflineUser() {
    activeUserId = null;
    try { localStorage.removeItem(OFFLINE_USER_KEY); } catch {}
  },

  getSyncStatus() {
    return syncStatus;
  },

  subscribeSyncStatus(listener) {
    listeners.add(listener);
    listener(syncStatus);
    return () => listeners.delete(listener);
  },

  usingSupabase: hasSupabase,
};
