"""School site links are not API endpoints; normalize shipped installer settings."""
from urllib.parse import urlparse

MANAGED_API = 'https://xgochomleomzyasmtjjm.supabase.co/functions/v1'
SCHOOL_HOSTS = {'bngss.online','www.bngss.online','bngss.lovable.app'}
RETIRED_BACKEND_HOSTS = {'dlkyxvhnnffblerwedjz.supabase.co','gwmszzoqqxmejefhayqf.supabase.co'}

def cloud_api_url(raw):
    value = str(raw or '').strip().rstrip('/')
    host = urlparse(value).hostname
    if not value or host in SCHOOL_HOSTS or host in RETIRED_BACKEND_HOSTS:
        return MANAGED_API
    if value.endswith('/functions/v1'):
        return value
    if host and host.endswith('.supabase.co'):
        return value.split('/functions/')[0] + '/functions/v1'
    return MANAGED_API