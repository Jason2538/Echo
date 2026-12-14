/**
 * 레거시 Firebase Cloud Messaging 서비스워커 호환 브리지
 * - 구버전 브라우저/FCM SDK가 firebase-messaging-sw.js를 호출해도
 *   통합 서비스워커(sw.js)가 앱 종료·백그라운드 푸시를 동일하게 처리합니다.
 */
importScripts('./sw.js');
