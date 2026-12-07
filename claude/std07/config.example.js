// Supabase 연결 설정 예시. 이 파일을 config.js로 복사하고 값을 채운다(config.js는 git에 올리지 않는다).
//   cp config.example.js config.js
// url·key는 Supabase 대시보드 Project Settings → API, 또는 supabase MCP의
// get_project_url / get_publishable_keys로 얻는다. 키는 publishable(sb_publishable_…)을 쓴다.
// service_role·secret 키는 절대 넣지 않는다(브라우저로 내려가는 파일이다).
window.STD07_SUPABASE = {
  url: 'https://<project-ref>.supabase.co',
  key: 'sb_publishable_...',
};
