/* Production main, with a read-only syscall observer for runtime timing evidence. */
#include "relay.h"
#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
static void *relay_memory;
static void *observe_calloc(size_t count,size_t size);
static ssize_t observe_write(int fd,const void *bytes,size_t length);
#define calloc observe_calloc
#define write observe_write
#define main relay_program
#include "main.c"
#undef main
#undef write
#undef calloc
static void *observe_calloc(size_t count,size_t size) {
    void *memory=calloc(count,size);if(count==1 && size==sizeof(Relay)) relay_memory=memory;return memory;
}
static ssize_t observe_write(int fd,const void *bytes,size_t length) {
    Relay *r=relay_memory;bool active=r && r->plan_active && fd==r->master;
    uint64_t at=platform_monotonic_ms();ssize_t count=write(fd,bytes,length);int saved=errno;
    if(active && count>0) {
        const char *kind=length==5 && !memcmp(bytes,"/exit",5)?"exit_text":length==1 && *(const unsigned char *)bytes==13?"enter":"other";
        char line[160];int size=snprintf(line,sizeof line,"{\"kind\":\"%s\",\"at\":%llu,\"written\":%ld}\n",kind,(unsigned long long)at,(long)count);
        int record=openat(r->directory,"runtime-writes.ndjson",O_WRONLY|O_CREAT|O_APPEND|O_NOFOLLOW|O_CLOEXEC,0600);
        assert(record>=0 && size>0 && (size_t)size<sizeof line && write(record,line,(size_t)size)==size);assert(close(record)==0);
    }
    errno=saved;return count;
}
int main(int argc,char **argv) { return relay_program(argc,argv); }
