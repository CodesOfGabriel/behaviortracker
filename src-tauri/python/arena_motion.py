"""Register the visible floor against the frame used for calibration."""

import cv2 as cv
import numpy as np


def align_frame(frame, arena_to_video, original_size, *, border_mode=cv.BORDER_REPLICATE):
    if arena_to_video is None:
        return frame
    height, width = frame.shape[:2]
    sx, sy = width / original_size[0], height / original_size[1]
    a, b, c, d, e, f = arena_to_video
    matrix = np.array([[a, b*sx/sy, c*sx], [d*sy/sx, e, f*sy]], np.float32)
    return cv.warpAffine(frame, matrix, (width, height), flags=cv.INTER_LINEAR | cv.WARP_INVERSE_MAP,
                         borderMode=border_mode)


class ArenaRegistration:
    def __init__(self, frame, floor, original_size):
        self.original_size = original_size
        height, width = frame.shape[:2]
        self.scale = np.array([width, height]) / original_size
        self.floor = (np.asarray([(p['x'], p['y']) for p in floor]) * self.scale).astype(np.float32)
        self.reference = self.gray(frame)
        mask = np.zeros((height, width), np.uint8)
        cv.fillPoly(mask, [np.rint(self.floor).astype(np.int32)], 255)
        self.mask = cv.erode(mask, np.ones((5, 5), np.uint8))
        self.minimum, self.maximum = self.floor.min(axis=0), self.floor.max(axis=0)
        self.span = self.maximum - self.minimum
        self.center = (self.maximum + self.minimum) / 2
        # Distribute points across the floor so one animal or reflection cannot dominate.
        points = []
        left, top = np.maximum(0, np.floor(self.minimum).astype(int))
        right, bottom = np.minimum((width, height), np.ceil(self.maximum).astype(int)+1)
        columns = np.linspace(left, right, 5, dtype=int)
        rows = np.linspace(top, bottom, 5, dtype=int)
        for y0, y1 in zip(rows, rows[1:]):
            for x0, x1 in zip(columns, columns[1:]):
                if x1 <= x0 or y1 <= y0:
                    continue
                tile = np.s_[y0:y1, x0:x1]
                corners = cv.goodFeaturesToTrack(self.reference[tile], 8, .025, 5, mask=self.mask[tile])
                if corners is not None:
                    points.extend(corners[:, 0] + (x0, y0))
        self.points = np.asarray(points, np.float32).reshape(-1, 1, 2)
        self.available = len(self.points) >= 12 and self.distributed(self.points[:, 0])
        self.last = None
        self.previous_gray = None
        self.step_motion_px = None
        self.sift = None
        self.descriptors = None

    @classmethod
    def from_video(cls, video, ffmpeg, floor, original_size, second, *, autorotate=True, processing_size=None, decoded_size=None):
        if not ffmpeg:
            return None
        try:
            from opencv_engine import read_frames
        except ImportError:
            from engine import read_frames
        if processing_size is None:
            ratio = min(1., 640 / original_size[0])
            processing_size = tuple(max(1, round(size*ratio)) for size in original_size)
        capture = read_frames(video, ffmpeg, *(decoded_size or original_size), autorotate=autorotate, seek_sec=second,
                              frame_limit=1, output_size=processing_size)
        try:
            frame = next(capture, None)
        except (OSError, ValueError):
            # Some inputs support sequential decoding but cannot seek to the calibration frame.
            return None
        finally:
            capture.close()
        registration = cls(frame, floor, original_size) if frame is not None else None
        return registration if registration is not None and registration.available else None

    def apply(self, frame, *, retry=True):
        size = self.reference.shape[::-1]
        view = frame if frame.shape[1::-1] == size else cv.resize(frame, size, interpolation=cv.INTER_AREA)
        matrix, motion = self.describe(self.estimate(view, relocalize=retry))
        return align_frame(frame, matrix, self.original_size, border_mode=cv.BORDER_CONSTANT), matrix, motion

    def gray(self, frame):
        return cv.cvtColor(frame, cv.COLOR_BGR2GRAY)

    def distributed(self, points):
        if len(points) < 8 or np.any(np.ptp(points, axis=0) < self.span*.42):
            return False
        quadrants = (points[:, 0] >= self.center[0]).astype(int) + 2*(points[:, 1] >= self.center[1])
        return np.count_nonzero(np.bincount(quadrants, minlength=4) >= 2) >= 3

    def fit(self, source, destination):
        if len(source) < 8:
            return None
        options = dict(method=cv.RANSAC, ransacReprojThreshold=1.1, maxIters=400)
        similarity, inliers = cv.estimateAffinePartial2D(source, destination, **options)
        if similarity is None or np.mean(inliers) < .55 or not self.distributed(source[inliers.ravel() == 1]):
            similarity = None
        affine, inliers = cv.estimateAffine2D(source, destination, **options)
        if affine is None or np.mean(inliers) < .6 or not self.distributed(source[inliers.ravel() == 1]):
            return similarity
        scale = np.linalg.svd(affine[:, :2], compute_uv=False)
        if np.linalg.det(affine[:, :2]) <= 0 or scale.min() < .65 or scale.max() > 1.5 or scale[0] / scale[1] > 1.25:
            return similarity
        if similarity is not None:
            support = inliers.ravel() == 1
            affine_error = np.median(np.linalg.norm(source[support] @ affine[:, :2].T + affine[:, 2] - destination[support], axis=1))
            simple_error = np.median(np.linalg.norm(source[support] @ similarity[:, :2].T + similarity[:, 2] - destination[support], axis=1))
            if simple_error < max(.32, affine_error*1.35):
                return similarity
        return affine

    def relocalize(self, gray):
        if self.sift is None:
            self.sift = cv.SIFT_create(nfeatures=450, contrastThreshold=.014)
            self.keypoints, self.descriptors = self.sift.detectAndCompute(self.reference, self.mask)
        if self.descriptors is None or len(self.descriptors) < 8:
            return None
        points, descriptors = self.sift.detectAndCompute(gray, None)
        if descriptors is None or len(descriptors) < 2:
            return None
        matcher = cv.BFMatcher(cv.NORM_L2)
        pairs = [a for a, b in matcher.knnMatch(self.descriptors, descriptors, k=2) if a.distance < .72*b.distance]
        unique = {match.trainIdx: match for match in sorted(pairs, key=lambda m: -m.distance)}
        source = np.float32([self.keypoints[m.queryIdx].pt for m in unique.values()])
        destination = np.float32([points[m.trainIdx].pt for m in unique.values()])
        return self.fit(source, destination)

    def track(self, source, gray, source_points, seed):
        tracked, forward, error = cv.calcOpticalFlowPyrLK(source, gray, source_points, seed,
            flags=cv.OPTFLOW_USE_INITIAL_FLOW, winSize=(19, 19), maxLevel=2)
        if tracked is None:
            return None
        back, reverse, _ = cv.calcOpticalFlowPyrLK(gray, source, tracked, source_points.copy(),
            flags=cv.OPTFLOW_USE_INITIAL_FLOW, winSize=(19, 19), maxLevel=2)
        if back is None:
            return None
        good = ((forward.ravel() == 1) & (reverse.ravel() == 1) & (error.ravel() < 18)
                & (np.linalg.norm(back-source_points, axis=2).ravel() < .85))
        height, width = gray.shape
        for xy in (source_points[:,0], tracked[:,0]):
            good &= (xy[:,0] >= 0) & (xy[:,0] < width) & (xy[:,1] >= 0) & (xy[:,1] < height)
        return self.fit(self.points[good, 0], tracked[good, 0])

    def valid_transform(self, transform, shape):
        if transform is None or not np.isfinite(transform).all():
            return False
        scale = np.linalg.svd(transform[:, :2], compute_uv=False)
        if scale.min() < .65 or scale.max() > 1.5:
            return False
        projected = cv.transform(self.floor[None, :, :], transform)[0]
        height, width = shape
        visible_area, _ = cv.intersectConvexConvex(cv.convexHull(projected),
                                                   np.float32([[0,0],[width,0],[width,height],[0,height]]))
        return visible_area > 0

    def estimate(self, frame, relocalize=True):
        self.step_motion_px = None
        if not self.available:
            return None
        gray = self.gray(frame)
        previous = self.last if self.previous_gray is not None else None
        if np.array_equal(gray, self.reference):
            transform = np.eye(2,3)
        else:
            transform = None
            if previous is not None:
                points = cv.transform(self.points,previous)
                transform = self.track(self.previous_gray,gray,points,points.copy())
                if not self.valid_transform(transform,gray.shape):
                    transform = None
            if relocalize or transform is None:
                prior = transform if transform is not None else self.last
                seed = cv.transform(self.points,prior) if prior is not None else self.points.copy()
                anchored = self.track(self.reference,gray,self.points,seed)
                if self.valid_transform(anchored,gray.shape):
                    transform = anchored
                elif transform is None and relocalize:
                    anchored = self.relocalize(gray)
                    if self.valid_transform(anchored,gray.shape):
                        transform = anchored
        if transform is None:
            self.previous_gray = None
            return None
        if previous is not None:
            shift = cv.transform(self.floor[None,:,:],transform)[0] - cv.transform(self.floor[None,:,:],previous)[0]
            self.step_motion_px = float(np.max(np.linalg.norm(shift/self.scale,axis=1)))
        self.last = transform
        self.previous_gray = gray
        return transform

    def describe(self, transform):
        if transform is None:
            return None, None
        change = self.floor @ transform[:, :2].T + transform[:, 2] - self.floor
        motion = float(np.max(np.linalg.norm(change / self.scale, axis=1)))
        # Absorb subpixel registration noise in stationary footage.
        if np.max(np.linalg.norm(change, axis=1)) < .55:
            return None, motion
        sx, sy = self.scale
        (a, b, c), (d, e, f) = transform
        return [float(v) for v in (a, b*sy/sx, c/sx, d*sx/sy, e, f/sy)], motion
