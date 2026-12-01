import {
  createUserWithEmailAndPassword,
  signOut,
  type User,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Unsubscribe,
} from 'firebase/firestore';
import {
  auth,
  db,
  emailToStaffInviteId,
  getStaffCreatorAuth,
  handleFirestoreError,
  isPrimaryOwnerUser,
  OperationType,
  PRIMARY_ADMIN_EMAIL,
  staffLoginIdToEmail,
} from '../firebase';
import {
  BlogPost,
  ChassisInspectionReport,
  MAX_VEHICLE_GALLERY_PHOTOS,
  PortalQuery,
  QueryStatus,
  StaffRole,
  Vehicle,
} from '../types/vehicle';

export interface CloudAdminRecord {
  uid: string;
  email: string;
  username?: string;
  fullName: string;
  role: StaffRole;
  portDesk?: string;
  createdAt?: string;
}

export interface CloudInventorySnapshot {
  initialized: boolean;
  vehicles: Vehicle[];
}

export async function getAuthorizedAdminProfile(
  user: User | null
): Promise<CloudAdminRecord | null> {
  if (!user) return null;
  if (
    user.email?.toLowerCase() === PRIMARY_ADMIN_EMAIL.toLowerCase() &&
    user.emailVerified
  ) {
    return {
      uid: user.uid,
      email: user.email || PRIMARY_ADMIN_EMAIL,
      fullName: user.displayName || 'Primary Owner',
      role: 'Super Admin',
      portDesk: 'Yokohama HQ · Owner',
    };
  }
  const path = `admins/${user.uid}`;
  try {
    const snap = await getDoc(doc(db, 'admins', user.uid));
    if (snap.exists()) {
      const data = snap.data() as Record<string, unknown>;
      return {
        uid: snap.id,
        email: String(data.email || user.email || ''),
        ...(data.username ? { username: String(data.username) } : {}),
        fullName: String(data.fullName || user.displayName || 'Staff Member'),
        role: (data.role as StaffRole) || 'Export Coordinator',
        ...(data.portDesk ? { portDesk: String(data.portDesk) } : {}),
      };
    }

    if (user.email && user.emailVerified) {
      const normalizedEmail = user.email.trim().toLowerCase();
      const inviteId = emailToStaffInviteId(normalizedEmail);
      if (inviteId.length >= 3 && inviteId.length <= 128) {
        const inviteSnap = await getDoc(doc(db, 'staff_invites', inviteId));
        if (inviteSnap.exists()) {
          const invite = inviteSnap.data() as Record<string, unknown>;
          if (String(invite.email || '').toLowerCase() === normalizedEmail) {
            return {
              uid: user.uid,
              email: normalizedEmail,
              fullName: String(invite.fullName || user.displayName || 'Staff Member'),
              role: (invite.role as StaffRole) || 'Export Coordinator',
              ...(invite.portDesk ? { portDesk: String(invite.portDesk) } : {}),
            };
          }
        }
      }
    }

    return null;
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.toLowerCase().includes('permission')
    ) {
      return null;
    }
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function checkUserIsAdmin(user: User | null): Promise<boolean> {
  const profile = await getAuthorizedAdminProfile(user);
  return profile !== null;
}

async function fitImageDataUrl(
  rawUrl: string,
  maxDimension: number,
  maxChars: number
): Promise<string> {
  if (!rawUrl || !rawUrl.startsWith('data:image/')) {
    return rawUrl.slice(0, maxChars);
  }
  if (rawUrl.length <= maxChars) return rawUrl;
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return rawUrl.slice(0, maxChars);
  }

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image load failed'));
      el.src = rawUrl;
    });

    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return rawUrl;

    let dim = maxDimension;
    let quality = 0.78;
    let result = rawUrl;

    for (let attempt = 0; attempt < 4; attempt++) {
      const scale = Math.min(1, dim / Math.max(w, h));
      const targetW = Math.max(1, Math.round(w * scale));
      const targetH = Math.max(1, Math.round(h * scale));

      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx) break;
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, targetW, targetH);
      ctx.drawImage(img, 0, 0, targetW, targetH);

      result = canvas.toDataURL('image/jpeg', quality);
      if (result.length <= maxChars) {
        return result;
      }
      dim = Math.round(dim * 0.78);
      quality = Math.max(0.5, quality - 0.1);
    }

    return result;
  } catch {
    return rawUrl;
  }
}

function sanitizeVehicleDocPayload(
  vehicle: Vehicle,
  coverImageUrl: string,
  photoCount: number,
  inlineUrlsOnly: string[]
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    id: vehicle.id,
    stockNo: String(vehicle.stockNo || '').slice(0, 40),
    make: String(vehicle.make || '').slice(0, 60),
    model: String(vehicle.model || '').slice(0, 80),
    trim: String(vehicle.trim || '').slice(0, 100),
    year: Number(vehicle.year) || 2020,
    month: Math.min(12, Math.max(1, Number(vehicle.month) || 1)),
    bodyType: String(vehicle.bodyType || 'SUV').slice(0, 40),
    chassisCode: String(vehicle.chassisCode || '').slice(0, 60),
    engineCc: Math.max(0, Number(vehicle.engineCc) || 0),
    fuel: vehicle.fuel || 'Gasoline',
    transmission: vehicle.transmission || 'Automatic',
    drive: vehicle.drive || '4WD',
    steering: vehicle.steering || 'RHD',
    mileageKm: Math.max(0, Number(vehicle.mileageKm) || 0),
    color: String(vehicle.color || '').slice(0, 60),
    seats: Math.max(1, Number(vehicle.seats) || 5),
    doors: Math.max(1, Number(vehicle.doors) || 5),
    auctionGrade: String(vehicle.auctionGrade || '4.5').slice(0, 16),
    interiorGrade: String(vehicle.interiorGrade || 'A').slice(0, 16),
    exteriorGrade: String(vehicle.exteriorGrade || 'A').slice(0, 16),
    yardPort: vehicle.yardPort || 'Yokohama',
    fobUsd: Math.max(0, Number(vehicle.fobUsd) || 0),
    m3Volume: Math.max(0, Number(vehicle.m3Volume) || 12),
    imageUrl: coverImageUrl,
    photoCount,
    inspectionAgency: vehicle.inspectionAgency || 'JEVIC',
    features: (vehicle.features || []).slice(0, 30).map((f) => String(f).slice(0, 120)),
    inspectorNote: String(vehicle.inspectorNote || '').slice(0, 2000),
    availability: vehicle.availability || 'Ready to Ship',
    updatedAt: serverTimestamp(),
  };

  if (inlineUrlsOnly.length > 0) {
    payload.galleryImages = inlineUrlsOnly.slice(0, 12);
  }
  if (vehicle.stockCountry) {
    payload.stockCountry = String(vehicle.stockCountry).slice(0, 60);
  }
  if (vehicle.stockLocation) {
    payload.stockLocation = vehicle.stockLocation;
  }
  if (vehicle.portBalancePort) {
    payload.portBalancePort = String(vehicle.portBalancePort).slice(0, 80);
  }
  if (vehicle.portArrivalDate && vehicle.portArrivalDate.trim()) {
    payload.portArrivalDate = String(vehicle.portArrivalDate).trim().slice(0, 40);
  }
  if (vehicle.vesselName && vehicle.vesselName.trim()) {
    payload.vesselName = String(vehicle.vesselName).trim().slice(0, 120);
  }
  if (vehicle.trackingStage) {
    payload.trackingStage = vehicle.trackingStage;
  }
  if (vehicle.portShippingMethod) {
    payload.portShippingMethod = vehicle.portShippingMethod;
  }
  if (typeof vehicle.depositUsd === 'number') {
    payload.depositUsd = Math.max(0, vehicle.depositUsd);
  }
  if (typeof vehicle.portBalanceUsd === 'number') {
    payload.portBalanceUsd = Math.max(0, vehicle.portBalanceUsd);
  }
  if (typeof vehicle.discountPct === 'number') {
    payload.discountPct = Math.min(95, Math.max(0, vehicle.discountPct));
  }

  return payload;
}

function docDataToVehicle(raw: Record<string, unknown>, id: string): Vehicle {
  return {
    id,
    stockNo: String(raw.stockNo || ''),
    make: String(raw.make || ''),
    model: String(raw.model || ''),
    trim: String(raw.trim || ''),
    year: Number(raw.year) || 2020,
    month: Number(raw.month) || 1,
    bodyType: (raw.bodyType as Vehicle['bodyType']) || 'SUV',
    chassisCode: String(raw.chassisCode || ''),
    engineCc: Number(raw.engineCc) || 0,
    fuel: (raw.fuel as Vehicle['fuel']) || 'Gasoline',
    transmission: (raw.transmission as Vehicle['transmission']) || 'Automatic',
    drive: (raw.drive as Vehicle['drive']) || '4WD',
    steering: (raw.steering as Vehicle['steering']) || 'RHD',
    mileageKm: Number(raw.mileageKm) || 0,
    color: String(raw.color || ''),
    seats: Number(raw.seats) || 5,
    doors: Number(raw.doors) || 5,
    auctionGrade: String(raw.auctionGrade || '4.5'),
    interiorGrade: String(raw.interiorGrade || 'A'),
    exteriorGrade: String(raw.exteriorGrade || 'A'),
    yardPort: (raw.yardPort as Vehicle['yardPort']) || 'Yokohama',
    ...(raw.stockCountry ? { stockCountry: String(raw.stockCountry) } : {}),
    ...(raw.stockLocation
      ? { stockLocation: raw.stockLocation as Vehicle['stockLocation'] }
      : {}),
    ...(raw.portBalancePort
      ? { portBalancePort: String(raw.portBalancePort) }
      : {}),
    ...(raw.portArrivalDate
      ? { portArrivalDate: String(raw.portArrivalDate) }
      : {}),
    ...(raw.vesselName ? { vesselName: String(raw.vesselName) } : {}),
    ...(raw.trackingStage
      ? { trackingStage: raw.trackingStage as Vehicle['trackingStage'] }
      : {}),
    ...(raw.portShippingMethod
      ? { portShippingMethod: raw.portShippingMethod as Vehicle['portShippingMethod'] }
      : {}),
    ...(typeof raw.depositUsd === 'number' ? { depositUsd: raw.depositUsd } : {}),
    ...(typeof raw.portBalanceUsd === 'number'
      ? { portBalanceUsd: raw.portBalanceUsd }
      : {}),
    fobUsd: Number(raw.fobUsd) || 0,
    ...(typeof raw.discountPct === 'number'
      ? { discountPct: raw.discountPct }
      : {}),
    m3Volume: Number(raw.m3Volume) || 12,
    imageUrl: String(raw.imageUrl || ''),
    ...(Array.isArray(raw.galleryImages)
      ? { galleryImages: raw.galleryImages.map(String) }
      : {}),
    ...(typeof raw.photoCount === 'number' ? { photoCount: raw.photoCount } : {}),
    inspectionAgency:
      (raw.inspectionAgency as Vehicle['inspectionAgency']) || 'JEVIC',
    features: Array.isArray(raw.features) ? raw.features.map(String) : [],
    inspectorNote: String(raw.inspectorNote || ''),
    availability:
      (raw.availability as Vehicle['availability']) || 'Ready to Ship',
  };
}

export function subscribeCloudInventory(
  onUpdate: (snapshot: CloudInventorySnapshot) => void,
  onError?: (err: unknown) => void
): Unsubscribe {
  let latestInitialized = false;
  let latestVehicles: Vehicle[] = [];
  let settingsLoaded = false;
  let vehiclesLoaded = false;

  const emitIfReady = () => {
    if (!settingsLoaded || !vehiclesLoaded) return;
    onUpdate({
      initialized: latestInitialized,
      vehicles: latestVehicles,
    });
  };

  const unsubSettings = onSnapshot(
    doc(db, 'portal_settings', 'inventory'),
    (snap) => {
      settingsLoaded = true;
      latestInitialized = snap.exists() && snap.data()?.initialized === true;
      emitIfReady();
    },
    (error) => {
      onError?.(error);
      handleFirestoreError(error, OperationType.GET, 'portal_settings/inventory');
    }
  );

  const unsubVehicles = onSnapshot(
    collection(db, 'vehicles'),
    (snap) => {
      vehiclesLoaded = true;
      const list = snap.docs.map((d) =>
        docDataToVehicle(d.data() as Record<string, unknown>, d.id)
      );
      // Sort newest added first using numeric timestamp suffix if present, preserving order
      list.sort((a, b) => {
        const tsA = Number(a.id.split('-').pop()) || 0;
        const tsB = Number(b.id.split('-').pop()) || 0;
        return tsB - tsA;
      });
      latestVehicles = list;
      emitIfReady();
    },
    (error) => {
      onError?.(error);
      handleFirestoreError(error, OperationType.LIST, 'vehicles');
    }
  );

  return () => {
    unsubSettings();
    unsubVehicles();
  };
}

export async function fetchVehicleGalleryFromFirestore(
  vehicleId: string
): Promise<string[]> {
  const path = `vehicles/${vehicleId}/photos`;
  try {
    const snap = await getDocs(collection(db, 'vehicles', vehicleId, 'photos'));
    if (snap.empty) return [];
    const items = snap.docs
      .map((d) => d.data() as { index?: number; dataUrl?: string })
      .filter((item) => typeof item.dataUrl === 'string' && item.dataUrl.length > 0)
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    return items.map((item) => item.dataUrl as string);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveVehicleToFirestore(vehicle: Vehicle): Promise<void> {
  const path = `vehicles/${vehicle.id}`;
  try {
    const rawGallery = (
      vehicle.galleryImages && vehicle.galleryImages.length > 0
        ? vehicle.galleryImages
        : [vehicle.imageUrl]
    )
      .filter(Boolean)
      .slice(0, MAX_VEHICLE_GALLERY_PHOTOS);

    const compressedCover = await fitImageDataUrl(
      rawGallery[0] || vehicle.imageUrl,
      860,
      180000
    );
    const compressedPhotos = await Promise.all(
      rawGallery.map((img) => fitImageDataUrl(img, 1200, 480000))
    );
    const carouselCandidates = await Promise.all(
      rawGallery.map((img) => fitImageDataUrl(img, 540, 42000))
    );

    const inlineCarouselGallery: string[] = [];
    let accumulatedCarouselChars = 0;
    for (const candidate of carouselCandidates) {
      if (inlineCarouselGallery.length >= MAX_VEHICLE_GALLERY_PHOTOS) break;
      if (accumulatedCarouselChars + candidate.length <= 480000) {
        inlineCarouselGallery.push(candidate);
        accumulatedCarouselChars += candidate.length;
      }
    }

    const existingPhotosSnap = await getDocs(
      collection(db, 'vehicles', vehicle.id, 'photos')
    );

    const batch = writeBatch(db);
    batch.set(doc(db, 'portal_settings', 'inventory'), {
      initialized: true,
      updatedAt: serverTimestamp(),
    });

    const vehicleDocRef = doc(db, 'vehicles', vehicle.id);
    batch.set(
      vehicleDocRef,
      sanitizeVehicleDocPayload(
        vehicle,
        compressedCover,
        compressedPhotos.length,
        inlineCarouselGallery
      )
    );

    const newPhotoIds = new Set(compressedPhotos.map((_, idx) => `photo_${idx}`));
    existingPhotosSnap.docs.forEach((pDoc) => {
      if (!newPhotoIds.has(pDoc.id)) {
        batch.delete(pDoc.ref);
      }
    });

    compressedPhotos.forEach((dataUrl, idx) => {
      const photoRef = doc(db, 'vehicles', vehicle.id, 'photos', `photo_${idx}`);
      batch.set(photoRef, {
        vehicleId: vehicle.id,
        index: idx,
        dataUrl,
        updatedAt: serverTimestamp(),
      });
    });

    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deleteVehicleFromFirestore(vehicleId: string): Promise<void> {
  const path = `vehicles/${vehicleId}`;
  try {
    const photosSnap = await getDocs(
      collection(db, 'vehicles', vehicleId, 'photos')
    );
    const batch = writeBatch(db);
    batch.set(doc(db, 'portal_settings', 'inventory'), {
      initialized: true,
      updatedAt: serverTimestamp(),
    });
    photosSnap.docs.forEach((pDoc) => batch.delete(pDoc.ref));
    batch.delete(doc(db, 'vehicles', vehicleId));
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function bulkDeleteVehiclesFromFirestore(
  vehicleIds: string[]
): Promise<void> {
  const path = 'vehicles';
  try {
    for (const vid of vehicleIds) {
      await deleteVehicleFromFirestore(vid);
    }
    if (vehicleIds.length === 0) {
      await setDoc(doc(db, 'portal_settings', 'inventory'), {
        initialized: true,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function clearAllVehiclesFromFirestore(): Promise<void> {
  const path = 'vehicles';
  try {
    const snap = await getDocs(collection(db, 'vehicles'));
    for (const vDoc of snap.docs) {
      const photosSnap = await getDocs(
        collection(db, 'vehicles', vDoc.id, 'photos')
      );
      const batch = writeBatch(db);
      photosSnap.docs.forEach((pDoc) => batch.delete(pDoc.ref));
      batch.delete(vDoc.ref);
      await batch.commit();
    }
    await setDoc(doc(db, 'portal_settings', 'inventory'), {
      initialized: true,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function syncLocalInventoryToCloud(vehicles: Vehicle[]): Promise<void> {
  const path = 'vehicles';
  try {
    if (vehicles.length === 0) {
      await clearAllVehiclesFromFirestore();
      return;
    }
    const existingSnap = await getDocs(collection(db, 'vehicles'));
    const nextIds = new Set(vehicles.map((v) => v.id));
    for (const docSnap of existingSnap.docs) {
      if (!nextIds.has(docSnap.id)) {
        await deleteVehicleFromFirestore(docSnap.id);
      }
    }
    for (const v of vehicles) {
      await saveVehicleToFirestore(v);
    }
    await setDoc(doc(db, 'portal_settings', 'inventory'), {
      initialized: true,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function createQueryInFirestore(
  item: PortalQuery
): Promise<void> {
  const path = `queries/${item.id}`;
  try {
    const safeId = item.id.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 120) || `q-${Date.now()}`;
    const payload: Record<string, unknown> = {
      id: safeId,
      referenceId: (item.referenceId.trim() || `PJV-${Date.now()}`).slice(0, 40),
      type: item.type,
      status: 'New',
      buyerName: (item.buyerName.trim() || 'Website Visitor').slice(0, 120),
      companyName: (item.companyName || '').trim().slice(0, 160),
      email: (item.email || '').trim().slice(0, 160),
      phoneWhatsApp: (item.phoneWhatsApp.trim() || 'WhatsApp / Inquiry').slice(0, 60),
      destinationPort: (item.destinationPort.trim() || 'To Be Confirmed').slice(0, 120),
      subject: (item.subject.trim() || 'Export Vehicle Inquiry').slice(0, 200),
      vehicleRefs: (item.vehicleRefs || []).slice(0, 20).map((r) => String(r).slice(0, 40)),
      notes: (item.notes || '').slice(0, 4000),
      createdAt: (item.createdAt || new Date().toISOString()).slice(0, 60),
      createdAtTs: serverTimestamp(),
    };
    if (item.shippingMethod) {
      payload.shippingMethod = item.shippingMethod;
    }
    if (typeof item.estimatedCifUsd === 'number') {
      payload.estimatedCifUsd = Math.max(0, item.estimatedCifUsd);
    }
    await setDoc(doc(db, 'queries', safeId), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export function subscribeAdminQueries(
  onUpdate: (queries: PortalQuery[]) => void
): Unsubscribe {
  return onSnapshot(
    collection(db, 'queries'),
    (snap) => {
      const list = snap.docs.map((d) => {
        const data = d.data() as Record<string, unknown>;
        return {
          id: d.id,
          referenceId: String(data.referenceId || ''),
          type: (data.type as PortalQuery['type']) || 'Vehicle Inquiry',
          status: (data.status as QueryStatus) || 'New',
          buyerName: String(data.buyerName || ''),
          companyName: String(data.companyName || ''),
          email: String(data.email || ''),
          phoneWhatsApp: String(data.phoneWhatsApp || ''),
          destinationPort: String(data.destinationPort || ''),
          ...(data.shippingMethod
            ? { shippingMethod: data.shippingMethod as PortalQuery['shippingMethod'] }
            : {}),
          subject: String(data.subject || ''),
          vehicleRefs: Array.isArray(data.vehicleRefs)
            ? data.vehicleRefs.map(String)
            : [],
          ...(typeof data.estimatedCifUsd === 'number'
            ? { estimatedCifUsd: data.estimatedCifUsd }
            : {}),
          notes: String(data.notes || ''),
          ...(data.adminNote ? { adminNote: String(data.adminNote) } : {}),
          createdAt: String(data.createdAt || ''),
        } satisfies PortalQuery;
      });
      list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      onUpdate(list);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, 'queries');
    }
  );
}

export async function updateQueryInFirestore(
  queryId: string,
  status: QueryStatus,
  adminNote?: string
): Promise<void> {
  const path = `queries/${queryId}`;
  try {
    const patch: Record<string, unknown> = { status };
    if (adminNote !== undefined) {
      patch.adminNote = String(adminNote).slice(0, 2000);
    }
    await updateDoc(doc(db, 'queries', queryId), patch);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteQueryFromFirestore(queryId: string): Promise<void> {
  const path = `queries/${queryId}`;
  try {
    await deleteDoc(doc(db, 'queries', queryId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function clearAllQueriesFromFirestore(): Promise<void> {
  const path = 'queries';
  try {
    const snap = await getDocs(collection(db, 'queries'));
    const batch = writeBatch(db);
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export function subscribeBlogPosts(
  isAdminUser: boolean,
  onUpdate: (posts: BlogPost[]) => void
): Unsubscribe {
  const q = isAdminUser
    ? collection(db, 'blogPosts')
    : query(collection(db, 'blogPosts'), where('status', '==', 'Published'));

  return onSnapshot(
    q,
    (snap) => {
      const posts = snap.docs.map((d) => {
        const data = d.data() as Record<string, unknown>;
        return {
          id: d.id,
          slug: String(data.slug || ''),
          title: String(data.title || ''),
          excerpt: String(data.excerpt || ''),
          content: String(data.content || ''),
          category: (data.category as BlogPost['category']) || 'Buying Guides',
          author: String(data.author || ''),
          coverImage: String(data.coverImage || ''),
          tags: Array.isArray(data.tags) ? data.tags.map(String) : [],
          status: (data.status as BlogPost['status']) || 'Published',
          publishedAt: String(data.publishedAt || ''),
          readMinutes: Number(data.readMinutes) || 4,
        } satisfies BlogPost;
      });
      posts.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
      onUpdate(posts);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, 'blogPosts');
    }
  );
}

export async function saveBlogPostToFirestore(post: BlogPost): Promise<void> {
  const path = `blogPosts/${post.id}`;
  try {
    const safeCover = await fitImageDataUrl(post.coverImage, 1100, 280000);
    await setDoc(doc(db, 'blogPosts', post.id), {
      id: post.id,
      slug: post.slug.slice(0, 140),
      title: post.title.slice(0, 200),
      excerpt: post.excerpt.slice(0, 500),
      content: post.content.slice(0, 40000),
      category: post.category,
      author: post.author.slice(0, 120),
      coverImage: safeCover,
      tags: (post.tags || []).slice(0, 15).map((t) => String(t).slice(0, 60)),
      status: post.status,
      publishedAt: post.publishedAt.slice(0, 40),
      readMinutes: Math.min(120, Math.max(1, Number(post.readMinutes) || 4)),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deleteBlogPostFromFirestore(postId: string): Promise<void> {
  const path = `blogPosts/${postId}`;
  try {
    await deleteDoc(doc(db, 'blogPosts', postId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function clearAllBlogPostsFromFirestore(): Promise<void> {
  const path = 'blogPosts';
  try {
    const snap = await getDocs(collection(db, 'blogPosts'));
    const batch = writeBatch(db);
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export function subscribeChassisReports(
  onUpdate: (reports: ChassisInspectionReport[]) => void
): Unsubscribe {
  return onSnapshot(
    collection(db, 'chassisReports'),
    (snap) => {
      const list = snap.docs.map((d) => {
        const data = d.data() as Record<string, unknown>;
        return {
          ...(data as unknown as ChassisInspectionReport),
          id: d.id,
        };
      });
      onUpdate(list);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, 'chassisReports');
    }
  );
}

export async function saveChassisReportToFirestore(
  report: ChassisInspectionReport
): Promise<void> {
  const path = `chassisReports/${report.id}`;
  try {
    const clean: Record<string, unknown> = {
      ...report,
      updatedAt: serverTimestamp(),
    };
    Object.keys(clean).forEach((key) => {
      if (clean[key] === undefined) delete clean[key];
    });
    await setDoc(doc(db, 'chassisReports', report.id), clean);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

function assertPrimaryOwner(): void {
  if (!isPrimaryOwnerUser(auth.currentUser)) {
    throw new Error(
      `Only the Store Owner (${PRIMARY_ADMIN_EMAIL}) can add, edit, or delete staff accounts.`
    );
  }
}

export async function fetchCloudAdmins(): Promise<CloudAdminRecord[]> {
  assertPrimaryOwner();
  const path = 'admins';
  try {
    const snap = await getDocs(collection(db, 'admins'));
    return snap.docs.map((d) => {
      const data = d.data() as Record<string, unknown>;
      return {
        uid: d.id,
        email: String(data.email || ''),
        ...(data.username ? { username: String(data.username) } : {}),
        fullName: String(data.fullName || ''),
        role: (data.role as StaffRole) || 'Export Coordinator',
        ...(data.portDesk ? { portDesk: String(data.portDesk) } : {}),
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function addCloudAdmin(
  adminUid: string,
  email: string,
  fullName: string,
  role: StaffRole,
  username?: string,
  portDesk?: string
): Promise<void> {
  assertPrimaryOwner();
  const path = `admins/${adminUid}`;
  try {
    const payload: Record<string, unknown> = {
      uid: adminUid,
      email: email.trim().toLowerCase(),
      fullName: fullName.trim().slice(0, 120),
      role,
      createdAt: serverTimestamp(),
    };
    if (username && username.trim()) {
      payload.username = username.trim().toLowerCase().slice(0, 60);
    }
    if (portDesk && portDesk.trim()) {
      payload.portDesk = portDesk.trim().slice(0, 80);
    }
    await setDoc(doc(db, 'admins', adminUid), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updateCloudAdmin(
  adminUid: string,
  params: {
    fullName: string;
    role: StaffRole;
    portDesk?: string;
  }
): Promise<void> {
  assertPrimaryOwner();
  const cleanName = params.fullName.trim().slice(0, 120);
  if (!cleanName) {
    throw new Error('Staff full name is required.');
  }
  const path = `admins/${adminUid}`;
  try {
    await updateDoc(doc(db, 'admins', adminUid), {
      fullName: cleanName,
      role: params.role,
      portDesk: (params.portDesk || 'Yokohama Export Desk').trim().slice(0, 80),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function createEmployeeAccountWithPassword(params: {
  fullName: string;
  username: string;
  password: string;
  role: StaffRole;
  portDesk: string;
}): Promise<CloudAdminRecord> {
  assertPrimaryOwner();
  const cleanUsername = params.username
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '');

  if (cleanUsername.length < 2 || cleanUsername.length > 60) {
    throw new Error(
      'Staff Username must be 2–60 characters (letters, numbers, dots, underscores, or hyphens).'
    );
  }
  if (params.password.length < 6) {
    throw new Error('Password must be at least 6 characters long.');
  }

  const internalEmail = staffLoginIdToEmail(cleanUsername);
  const creatorAuth = getStaffCreatorAuth();

  let newUid = '';
  try {
    const cred = await createUserWithEmailAndPassword(
      creatorAuth,
      internalEmail,
      params.password
    );
    newUid = cred.user.uid;
  } finally {
    await signOut(creatorAuth).catch(() => {});
  }

  await addCloudAdmin(
    newUid,
    internalEmail,
    params.fullName,
    params.role,
    cleanUsername,
    params.portDesk
  );

  return {
    uid: newUid,
    email: internalEmail,
    username: cleanUsername,
    fullName: params.fullName.trim(),
    role: params.role,
    portDesk: params.portDesk.trim() || 'Yokohama Export Desk',
  };
}

export async function removeCloudAdmin(adminUid: string): Promise<void> {
  assertPrimaryOwner();
  const path = `admins/${adminUid}`;
  try {
    await deleteDoc(doc(db, 'admins', adminUid));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export interface StaffInviteRecord {
  id: string;
  email: string;
  fullName: string;
  role: StaffRole;
  portDesk?: string;
}

export async function fetchStaffInvites(): Promise<StaffInviteRecord[]> {
  assertPrimaryOwner();
  const path = 'staff_invites';
  try {
    const snap = await getDocs(collection(db, 'staff_invites'));
    return snap.docs.map((d) => {
      const data = d.data() as Record<string, unknown>;
      return {
        id: d.id,
        email: String(data.email || ''),
        fullName: String(data.fullName || ''),
        role: (data.role as StaffRole) || 'Export Coordinator',
        ...(data.portDesk ? { portDesk: String(data.portDesk) } : {}),
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function addStaffInvite(params: {
  email: string;
  fullName: string;
  role: StaffRole;
  portDesk?: string;
}): Promise<StaffInviteRecord> {
  assertPrimaryOwner();
  const normalizedEmail = params.email.trim().toLowerCase();
  if (
    normalizedEmail.length < 3 ||
    normalizedEmail.length > 120 ||
    !normalizedEmail.includes('@')
  ) {
    throw new Error('Enter a valid employee email address (3–120 characters).');
  }
  if (normalizedEmail === PRIMARY_ADMIN_EMAIL.toLowerCase()) {
    throw new Error('Store Owner email already has permanent Super Admin access.');
  }
  const cleanName = params.fullName.trim().slice(0, 120);
  if (!cleanName) {
    throw new Error('Enter the employee full name.');
  }

  const inviteId = emailToStaffInviteId(normalizedEmail);
  if (inviteId.length < 3 || inviteId.length > 128) {
    throw new Error('Email format is invalid for staff authorization.');
  }

  const path = `staff_invites/${inviteId}`;
  try {
    const cleanDesk = (params.portDesk || '').trim().slice(0, 80);
    const payload: Record<string, unknown> = {
      id: inviteId,
      email: normalizedEmail,
      fullName: cleanName,
      role: params.role,
      createdAt: serverTimestamp(),
    };
    if (cleanDesk) {
      payload.portDesk = cleanDesk;
    }
    await setDoc(doc(db, 'staff_invites', inviteId), payload);
    return {
      id: inviteId,
      email: normalizedEmail,
      fullName: cleanName,
      role: params.role,
      ...(cleanDesk ? { portDesk: cleanDesk } : {}),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updateStaffInvite(
  inviteId: string,
  params: {
    fullName: string;
    role: StaffRole;
    portDesk?: string;
  }
): Promise<void> {
  assertPrimaryOwner();
  const cleanName = params.fullName.trim().slice(0, 120);
  if (!cleanName) {
    throw new Error('Staff full name is required.');
  }
  const path = `staff_invites/${inviteId}`;
  try {
    await updateDoc(doc(db, 'staff_invites', inviteId), {
      fullName: cleanName,
      role: params.role,
      portDesk: (params.portDesk || 'Yokohama Export Desk').trim().slice(0, 80),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function removeStaffInvite(inviteId: string): Promise<void> {
  assertPrimaryOwner();
  const path = `staff_invites/${inviteId}`;
  try {
    await deleteDoc(doc(db, 'staff_invites', inviteId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export function getActiveAdminUid(): string | null {
  return auth.currentUser?.uid || null;
}
